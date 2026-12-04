package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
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
		if !visible(c.Name, 1, 64) || !visible(c.Token, 16, 256) {
			return errors.New("invalid client fields")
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
		Port:      envInt("PORT", 8080, 65535),
		Workers:   envInt("WORKERS", 2, 16),
		Timeout:   envInt("TASK_TIMEOUT_SECONDS", 300, 86400),
		MaxInput:  int64(envInt("MAX_INPUT_MIB", 2048, 65536)) << 20,
		MaxOutput: int64(envInt("MAX_OUTPUT_MIB", 1024, 65536)) << 20,
		MaxMS:     int64(envInt("MAX_AUDIO_SECONDS", 21600, 86400)) * 1000,
		DataDir:   os.Getenv("DATA_DIR"),
	}
	if cfg.DataDir == "" {
		cfg.DataDir = "/data"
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
	scratch, _, err := createScratch(cfg.DataDir, false)
	if err != nil || scratch.Close() != nil {
		log.Fatal("DATA_DIR must be a writable scratch directory")
	}
	a := &App{cfg: cfg, slots: make(chan struct{}, cfg.Workers)}
	signals, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	probe, finishProbe := context.WithTimeout(signals, 5*time.Second)
	err = a.verifyWorker(probe)
	finishProbe()
	if err != nil {
		log.Fatal("media worker startup failed: ", err)
	}
	ln, err := net.Listen("tcp", ":"+strconv.Itoa(cfg.Port))
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: a, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Minute,
		WriteTimeout: 30 * time.Minute, IdleTimeout: time.Minute, MaxHeaderBytes: 32 << 10}
	go func() {
		err := srv.Serve(&limitedListener{Listener: ln, slots: make(chan struct{}, 128), done: make(chan struct{})})
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("ready api=go worker=libav port=%d workers=%d", cfg.Port, cfg.Workers)
	<-signals.Done()
	a.stopping.Store(true)
	shutdown, finish := context.WithTimeout(context.Background(), 12*time.Second)
	defer finish()
	if err := srv.Shutdown(shutdown); err != nil {
		srv.Close()
	}
}
