package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

func newCallbackClient(caFile string) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.MaxResponseHeaderBytes = 32 << 10
	if caFile != "" {
		pem, err := os.ReadFile(caFile)
		pool := x509.NewCertPool()
		if err != nil || !pool.AppendCertsFromPEM(pem) {
			log.Fatal("invalid CALLBACK_CA_FILE")
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &http.Client{Transport: transport, Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (a *App) sendNotice(client *http.Client, n *Notice) int {
	// A config change must not send old events to a different destination.
	for _, c := range a.cfg.Clients {
		if c.Name != n.Owner || c.Callback == "" || c.Callback != n.Target {
			continue
		}
		req, err := http.NewRequest(http.MethodPost, c.Callback, strings.NewReader(n.Body))
		if err != nil {
			return 0
		}
		stamp := strconv.FormatInt(time.Now().Unix(), 10)
		mac := hmac.New(sha256.New, []byte(c.Secret))
		io.WriteString(mac, stamp+"."+n.Event+"."+n.Body)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Extractor-Event-Id", n.Event)
		req.Header.Set("X-Extractor-Timestamp", stamp)
		req.Header.Set("X-Extractor-Signature", "v1="+hex.EncodeToString(mac.Sum(nil)))
		resp, err := client.Do(req)
		if err != nil {
			return 0
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	return 0
}

func (a *App) delivery(ctx context.Context, client *http.Client) {
	defer client.CloseIdleConnections()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for !a.stopping.Load() && ctx.Err() == nil {
		n := a.nextNotice()
		if n == nil {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				continue
			}
		}
		// Allow an in-flight call to finish within the HTTP timeout on graceful shutdown.
		a.delivered(n, a.sendNotice(client, n))
	}
}
