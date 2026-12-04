package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

func envInt(key string, fallback, max int) int {
	raw, ok := os.LookupEnv(key)
	if !ok {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 1 || v > max {
		log.Fatalf("invalid %s", key)
	}
	return v
}

func visible(s string, min, max int) bool {
	if len(s) < min || len(s) > max {
		return false
	}
	for _, c := range s {
		if c < 33 || c > 126 {
			return false
		}
	}
	return true
}

func validateClients(clients []Client) error {
	if len(clients) < 1 || len(clients) > 32 {
		return errors.New("expected 1 to 32 clients")
	}
	for i, c := range clients {
		if !visible(c.Name, 1, 64) || !visible(c.Token, 16, 256) || !visible(c.Callback, 0, 2048) || !visible(c.Secret, 0, 256) {
			return errors.New("invalid client fields")
		}
		if c.Callback != "" {
			u, err := url.ParseRequestURI(c.Callback)
			if err != nil || !strings.HasPrefix(c.Callback, "https://") || u.Hostname() == "" ||
				strings.ContainsAny(c.Callback, "@#") || len(c.Secret) < 16 {
				return errors.New("invalid callback configuration")
			}
		}
		for _, other := range clients[:i] {
			if other.Name == c.Name || other.Token == c.Token {
				return errors.New("duplicate client")
			}
		}
	}
	return nil
}

func config() Config {
	cfg := Config{
		Port:       envInt("PORT", 8080, 65535),
		Workers:    envInt("WORKERS", 2, 16),
		WorkerJobs: envInt("WORKER_JOBS", 1, 1000),
		Timeout:    envInt("TASK_TIMEOUT_SECONDS", 300, 86400),
		TTL:        envInt("RESULT_TTL_SECONDS", 86400, 2592000),
		History:    envInt("HISTORY_SECONDS", 604800, 31536000),
		MaxInput:   int64(envInt("MAX_INPUT_MIB", 2048, 65536)) << 20,
		MaxOutput:  int64(envInt("MAX_OUTPUT_MIB", 1024, 65536)) << 20,
		MaxMS:      int64(envInt("MAX_AUDIO_SECONDS", 21600, 86400)) * 1000,
		MaxPending: envInt("MAX_PENDING", 16, 1024),
		PerOwner:   envInt("MAX_CLIENT_PENDING", 8, 1024),
		CAFile:     os.Getenv("CALLBACK_CA_FILE"),
		DataDir:    os.Getenv("DATA_DIR"),
	}
	if cfg.History < cfg.TTL {
		log.Fatal("HISTORY_SECONDS < RESULT_TTL_SECONDS")
	}
	raw, err := os.ReadFile(os.Getenv("CLIENTS_FILE"))
	if err != nil || json.Unmarshal(raw, &cfg.Clients) != nil {
		log.Fatal("CLIENTS_FILE must contain a client array")
	}
	if err = validateClients(cfg.Clients); err != nil {
		log.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	cfg.WorkerPath = filepath.Join(filepath.Dir(exe), "extractor-worker")
	return cfg
}

// Keep HTTP connection memory bounded, independently of the upload/worker quotas.
type limitedListener struct {
	net.Listener
	slots chan struct{}
	done  chan struct{}
	once  sync.Once
}
type limitedConn struct {
	net.Conn
	slots chan struct{}
	once  sync.Once
}

func (c *limitedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { <-c.slots })
	return err
}
func (l *limitedListener) Accept() (net.Conn, error) {
	select {
	case l.slots <- struct{}{}:
	case <-l.done:
		return nil, net.ErrClosed
	}
	c, err := l.Listener.Accept()
	if err != nil {
		<-l.slots
		return nil, err
	}
	return &limitedConn{Conn: c, slots: l.slots}, nil
}
func (l *limitedListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return l.Listener.Close()
}
func main() {
	syscall.Umask(0077)
	cfg := config()
	callbackClient := newCallbackClient(cfg.CAFile)
	if cfg.DataDir == "" || os.Chdir(cfg.DataDir) != nil {
		log.Fatal("DATA_DIR must exist")
	}
	dir, err := os.Open(".")
	if err != nil || syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		log.Fatal("data volume unavailable or already in use")
	}
	defer dir.Close()
	a := &App{cfg: cfg, dir: dir, wake: make(chan struct{}, cfg.Workers), uploading: make(map[string]int)}
	a.initStore()
	defer a.db.Close()
	ln, err := net.Listen("tcp", ":"+strconv.Itoa(cfg.Port))
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: a, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Minute,
		WriteTimeout: 30 * time.Minute, IdleTimeout: time.Minute, MaxHeaderBytes: 32 << 10}
	signals, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < cfg.Workers; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); a.schedule(ctx) }()
	}
	wg.Add(1)
	go func() { defer wg.Done(); a.delivery(ctx, callbackClient) }()
	deadline := time.Now().Add(10 * time.Second)
	for a.live.Load() == 0 {
		if time.Now().After(deadline) {
			log.Fatal("no worker available")
		}
		time.Sleep(25 * time.Millisecond)
	}
	go func() {
		err := srv.Serve(&limitedListener{Listener: ln, slots: make(chan struct{}, 128), done: make(chan struct{})})
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("ready api=go worker=libav port=%d workers=%d", cfg.Port, cfg.Workers)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			a.collect()
		case <-signals.Done():
			a.stopping.Store(true)
			shutdown, finish := context.WithTimeout(context.Background(), 12*time.Second)
			err := srv.Shutdown(shutdown)
			finish()
			cancel()
			if err != nil {
				srv.Close()
			}
			wg.Wait()
			if err != nil {
				log.Fatal("shutdown timed out; recover unfinished uploads and jobs on restart")
			}
			return
		}
	}
}
