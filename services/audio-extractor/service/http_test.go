package main

import (
	"bytes"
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
	a := &App{slots: make(chan struct{}, 1)}
	check := func(path string, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		a.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != want {
			t.Fatalf("%s: got %d, want %d", path, w.Code, want)
		}
	}
	check("/readyz", 200)
	check("/capacityz", 200)
	a.slots <- struct{}{}
	check("/readyz", 200)
	check("/capacityz", 503)
	a.stopping.Store(true)
	check("/readyz", 503)
	check("/healthz", 200)
}

func TestExtractionRoutesAndCapacityErrors(t *testing.T) {
	const token = "0123456789abcdef"
	a := &App{cfg: Config{Clients: []Client{{Name: "fixture", Token: token}}, MaxInput: 1024}, slots: make(chan struct{}, 1)}
	a.slots <- struct{}{}
	for _, tc := range []struct {
		method, path, token string
		want                int
		code                string
	}{
		{"POST", "/v1/tasks", "", 404, "NOT_FOUND"},
		{"GET", "/v1/tasks/old/result", token, 404, "NOT_FOUND"},
		{"POST", "/v1/extractions", "", 401, "UNAUTHORIZED"},
		{"GET", "/v1/extractions", token, 405, "METHOD_NOT_ALLOWED"},
		{"POST", "/v1/extractions", token, 503, "SERVICE_UNAVAILABLE"},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader("upload"))
		r.Header.Set("Content-Type", "multipart/form-data; boundary=fixture")
		if tc.token != "" {
			r.Header.Set("Authorization", "Bearer "+tc.token)
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		var body struct{ Error struct{ Code string } }
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != tc.want || body.Error.Code != tc.code {
			t.Errorf("%s %s: status %d body %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}

func TestScratchUsesAnonymousFilesAndReadOnlyInput(t *testing.T) {
	dir := t.TempDir()
	out, in, err := createScratch(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	defer in.Close()
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("scratch directory contains entries: %v (%v)", entries, err)
	}
	if _, err = out.WriteString("input"); err != nil {
		t.Fatal(err)
	}
	if data, err := io.ReadAll(in); err != nil || string(data) != "input" {
		t.Fatalf("input copy did not contain bytes: %q (%v)", data, err)
	}
	if _, err = in.WriteString("change"); err == nil {
		t.Fatal("the worker input descriptor is writable")
	}
}

func TestAudioHeadersAndBody(t *testing.T) {
	file, _, err := createScratch(t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	const binary = "audio bytes"
	if _, err := file.WriteString(binary); err != nil {
		t.Fatal(err)
	}
	sha := strings.Repeat("a", 64)
	offset := int64(-25)
	record := httptest.NewRecorder()
	serveAudio(record, httptest.NewRequest("POST", "/v1/extractions", nil), file,
		&Audio{Size: int64(len(binary)), SHA: sha, Offset: &offset, MIME: "audio/mp4", Filename: "audio.m4a"})
	if record.Code != 200 || record.Body.String() != binary ||
		record.Header().Get("Content-Type") != "audio/mp4" || record.Header().Get("Content-Length") != "11" ||
		record.Header().Get("X-Audio-SHA256") != sha || record.Header().Get("X-Audio-Offset-Ms") != "-25" ||
		record.Header().Get("Content-Disposition") != `attachment; filename="audio.m4a"` {
		t.Fatalf("unexpected result: %+v %q", record.Result().Header, record.Body.String())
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
		job := Job{Track: -1}
		rc := readUpload(&src, form.Boundary(), int64(len(tc.body)), int64(tc.limit), io.Discard, &job)
		if rc != tc.code || rc == 200 && job.Track != 1 {
			t.Errorf("got status %d track %d, expected %d", rc, job.Track, tc.code)
		}
	}
}
