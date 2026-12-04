package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestReadinessIndependentOfCapacity(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		t.Fatal(err)
	}
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	a := &App{db: db, dir: dir, cfg: Config{MaxPending: 1, PerOwner: 1}}
	check := func(path string, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		a.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != want {
			t.Fatalf("%s: got %d, want %d", path, w.Code, want)
		}
	}
	// Briefly no worker during replacement.
	check("/readyz", 200)
	check("/capacityz", 503)
	a.live.Store(1)
	a.uploading = map[string]int{"busy": 1}
	check("/readyz", 200)
	check("/capacityz", 503)
	if a.reserve("other") != 503 {
		t.Fatal("full queue must still reject uploads")
	}
	delete(a.uploading, "busy")
	a.cfg.MaxOutput = 1 << 60 // exceed available disk space
	check("/readyz", 200)
	check("/capacityz", 503)
	a.stopping.Store(true)
	check("/readyz", 503)
	check("/healthz", 200)
}

func TestResultBytesArePreserved(t *testing.T) {
	body := json.RawMessage(`{"event": "task.succeeded", "idempotency_key":"<a>&\/"}`)
	w := httptest.NewRecorder()
	respond(w, 200, body)
	if !bytes.Equal(w.Body.Bytes(), body) {
		t.Fatal(w.Body.String())
	}
}

func TestAudioBounds(t *testing.T) {
	for _, r := range []string{"bytes=-0", "bytes=+0-9", "bytes=3-2", "bytes=10-", "bytes=1-2,4-5", "bytes=0-18446744073709551616"} {
		if _, _, ok := audioBounds(r, 10); ok {
			t.Errorf("unexpectedly accepted %q", r)
		}
	}
	for _, r := range []string{"bytes=-100", "bytes=0-", "bytes=0-18446744073709551615"} {
		if first, last, ok := audioBounds(r, 10); !ok || first != 0 || last != 9 {
			t.Errorf("incorrect range %q", r)
		}
	}
}

func TestParseACK(t *testing.T) {
	if parseACK(strings.NewReader(`{"event_id":"evt_a"}`)) != "evt_a" {
		t.Fatal("valid ACK")
	}
	for _, s := range []string{`{"event_id":null}`, `{"event_id":"a","event_id":"b"}`, `{"event_id":"a"}{}`, `{"event_id":"a\u0000b"}`} {
		if parseACK(strings.NewReader(s)) != "" {
			t.Errorf("invalid ACK accepted: %s", s)
		}
	}
}

func TestReadUpload(t *testing.T) {
	var b bytes.Buffer
	form := multipart.NewWriter(&b)
	f, err := form.CreateFormFile("file", "test.mp4")
	if err != nil {
		t.Fatal(err)
	}
	content := bytes.Repeat([]byte{0}, 3*formOverhead)
	f.Write(content)
	form.WriteField("audio_track", "1")
	form.Close()
	for _, tc := range []struct {
		body        []byte
		limit, code int
	}{
		{b.Bytes(), len(content), 200},
		{bytes.TrimSuffix(b.Bytes(), []byte("\r\n")), len(content), 200},
		{b.Bytes(), len(content) - 1, 413},
		{b.Bytes()[:b.Len()-8], len(content), 400},
		{append(b.Bytes(), '!'), len(content), 400},
	} {
		src := formReader{src: bytes.NewReader(tc.body), deadline: transferDeadline{set: func(time.Time) error { return nil }}}
		s := Submission{Track: -1}
		rc := readUpload(&src, form.Boundary(), int64(len(tc.body)), int64(tc.limit), io.Discard, &Client{}, &s)
		if rc != tc.code || rc == 200 && s.Track != 1 {
			t.Errorf("got status %d track %d, expected %d", rc, s.Track, tc.code)
		}
	}
}
