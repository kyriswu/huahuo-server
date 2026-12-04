package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	transferChunk = 64 << 10
	formOverhead  = 128 << 10
)

var httpErrors = map[int]string{
	400: "BAD_REQUEST", 401: "UNAUTHORIZED", 404: "NOT_FOUND",
	405: "METHOD_NOT_ALLOWED", 408: "TRANSFER_TIMEOUT", 409: "CONFLICT",
	410: "GONE", 411: "LENGTH_REQUIRED", 413: "PAYLOAD_TOO_LARGE",
	415: "UNSUPPORTED_MEDIA_TYPE", 416: "RANGE_NOT_SATISFIABLE",
	422: "INVALID_ARGUMENT", 429: "TOO_MANY_REQUESTS", 503: "SERVICE_UNAVAILABLE",
}

func respond(w http.ResponseWriter, status int, body any) {
	if status == 401 {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	if status >= 400 {
		code := httpErrors[status]
		if code == "" {
			code = "INTERNAL_ERROR"
		}
		body = map[string]any{"error": map[string]string{"code": code}}
	}
	// Emit the exact outbox bytes. Marshaling RawMessage could change legacy
	// C JSON formatting or escape characters used in a signed event.
	data, raw := body.(json.RawMessage)
	if !raw {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			respond(w, 500, nil)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(data)
}

func (a *App) authenticate(auth string) *Client {
	scheme, token, _ := strings.Cut(auth, " ")
	if !strings.EqualFold(scheme, "Bearer") || len(token) == 0 || len(token) > 256 {
		return nil
	}
	for i := range a.cfg.Clients {
		client := &a.cfg.Clients[i]
		if subtle.ConstantTimeCompare([]byte(token), []byte(client.Token)) == 1 {
			return client
		}
	}
	return nil
}

func httpID(s string) bool {
	if len(s) == 0 || len(s) >= 48 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func taskRoute(path string) (id, action, method string) {
	if path == "/v1/tasks" {
		return "", "submit", "POST"
	}
	tail, ok := strings.CutPrefix(path, "/v1/tasks/")
	if !ok {
		return "", "", ""
	}
	id, sub, hasSub := strings.Cut(tail, "/")
	if !httpID(id) {
		return "", "", ""
	}
	if !hasSub {
		return id, "status", "GET"
	}
	switch sub {
	case "ack":
		return id, sub, "POST"
	case "result", "audio":
		return id, sub, "GET"
	default:
		return "", "", ""
	}
}

func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	for _, key := range []string{"Authorization", "Content-Length", "Content-Type", "Idempotency-Key", "Range", "If-Range"} {
		if len(r.Header.Values(key)) > 1 {
			respond(w, 400, nil)
			return
		}
	}
	path := r.URL.Path
	if path == "/healthz" || path == "/readyz" || path == "/capacityz" {
		switch {
		case r.Method != "GET":
			respond(w, 405, nil)
		case path != "/healthz" && !a.ready(r.Context()):
			respond(w, 503, nil)
		case path == "/capacityz" && !a.hasCapacity():
			respond(w, 503, nil)
		default:
			respond(w, 200, map[string]string{"status": "ok"})
		}
		return
	}
	client := a.authenticate(r.Header.Get("Authorization"))
	if client == nil {
		respond(w, 401, nil)
		return
	}
	id, action, method := taskRoute(path)
	if method == "" {
		respond(w, 404, nil)
		return
	}
	if r.Method != method {
		respond(w, 405, nil)
		return
	}
	if method == "POST" && (len(r.TransferEncoding) != 0 || r.ContentLength < 0 ||
		r.ContentLength == 0 && r.Header.Get("Content-Length") == "") {
		respond(w, 411, nil)
		return
	}
	if method == "GET" && (len(r.TransferEncoding) != 0 || r.ContentLength != 0) {
		respond(w, 400, nil)
		return
	}
	var event string
	switch action {
	case "submit":
		a.upload(w, r, client)
		return
	case "ack":
		if r.ContentLength > 1024 {
			respond(w, 413, nil)
			return
		}
		http.NewResponseController(w).SetReadDeadline(time.Now().Add(time.Minute))
		if event = parseACK(io.LimitReader(r.Body, 1024)); event == "" {
			respond(w, 422, nil)
			return
		}
	}
	status, body, file := a.task(client.Name, id, action, event)
	if file != nil {
		defer file.Close()
		if status == 200 {
			serveAudio(w, r, file, body.(*Audio))
			return
		}
	}
	respond(w, status, body)
}

// Decode exactly one field. Reject duplicate keys, unknown keys and trailing JSON.
func parseACK(r io.Reader) string {
	d := json.NewDecoder(r)
	if t, _ := d.Token(); t != json.Delim('{') {
		return ""
	}
	if t, _ := d.Token(); t != "event_id" {
		return ""
	}
	var id string
	if d.Decode(&id) != nil || !httpID(id) {
		return ""
	}
	if t, _ := d.Token(); t != json.Delim('}') {
		return ""
	}
	if _, err := d.Token(); err != io.EOF {
		return ""
	}
	return id
}

// Refresh an idle limit on progress without extending the overall transfer cap.
type transferDeadline struct {
	set       func(time.Time) error
	end, next time.Time
}

func (d *transferDeadline) tick() {
	now := time.Now()
	if !now.Before(d.next) {
		until := now.Add(time.Minute)
		if until.After(d.end) {
			until = d.end
		}
		d.set(until)
		d.next = now.Add(time.Second)
	}
}

var errFormTooLarge = errors.New("multipart overhead exceeds limit")

// The standard multipart reader buffers some data past each boundary. Count
// all bytes, bound metadata while reading headers, and reject trailing junk.
type formReader struct {
	src              io.Reader
	deadline         transferDeadline
	total, fileBytes int64
	readingFile      bool
	tail             [78]byte // CRLF--, up to 70 boundary bytes, --CRLF
}

func (f *formReader) Read(p []byte) (int, error) {
	f.deadline.tick()
	n, err := f.src.Read(p)
	f.total += int64(n)
	if !f.readingFile && f.total-f.fileBytes > formOverhead+transferChunk {
		return 0, errFormTooLarge
	}
	k := min(n, len(f.tail))
	copy(f.tail[:], f.tail[k:])
	copy(f.tail[len(f.tail)-k:], p[n-k:n])
	return n, err
}

func formError(err error) int {
	var fsErr *os.PathError
	switch {
	case errors.Is(err, errFormTooLarge), errors.Is(err, multipart.ErrMessageTooLarge):
		return 413
	case errors.Is(err, os.ErrDeadlineExceeded):
		return 408
	case errors.As(err, &fsErr):
		return 503
	default:
		return 400
	}
}

func readUpload(src *formReader, boundary string, length, limit int64, file io.Writer, client *Client, s *Submission) int {
	form := multipart.NewReader(src, boundary)
	seen := make(map[string]bool)
	maxField := map[string]int64{"profile": 23, "audio_track": 11, "callback_url": 2048}
	for {
		part, err := form.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return formError(err)
		}
		name := part.FormName()
		if seen[name] || len(part.Header.Values("Content-Transfer-Encoding")) != 0 ||
			len(part.Header.Values("Content-Disposition")) != 1 {
			return 422
		}
		seen[name] = true
		if name == "file" {
			src.readingFile = true
			n, err := io.Copy(file, io.LimitReader(part, limit+1))
			src.readingFile = false
			if err != nil {
				return formError(err)
			}
			if n > limit {
				return 413
			}
			src.fileBytes = n
			continue
		}
		maxLen, ok := maxField[name]
		if !ok {
			return 422
		}
		value, err := io.ReadAll(io.LimitReader(part, maxLen+1))
		if err != nil {
			return formError(err)
		}
		if int64(len(value)) > maxLen {
			return 422
		}
		v := string(value)
		if v == "" {
			continue
		}
		switch name {
		case "profile":
			if v != "copy" && v != "auto" && v != "wav_16k_mono" {
				return 422
			}
			s.Profile = v
		case "audio_track":
			index, err := strconv.ParseUint(v, 10, 31)
			if err != nil {
				return 422
			}
			s.Track = int(index)
		case "callback_url":
			if v != client.Callback {
				return 422
			}
			s.Callback = v
		}
	}
	final := []byte("\r\n--" + boundary + "--")
	if src.total != length || !bytes.HasSuffix(bytes.TrimSuffix(src.tail[:], []byte("\r\n")), final) {
		return 400
	}
	if src.fileBytes == 0 {
		return 422
	}
	if src.total-src.fileBytes > formOverhead {
		return 413
	}
	return 200
}

func (a *App) upload(w http.ResponseWriter, r *http.Request, client *Client) {
	key := r.Header.Get("Idempotency-Key")
	if !visible(key, 1, 128) {
		respond(w, 422, nil)
		return
	}
	if r.ContentLength > a.cfg.MaxInput+formOverhead {
		respond(w, 413, nil)
		return
	}
	contentType := r.Header.Get("Content-Type")
	if !strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data;") {
		respond(w, 415, nil)
		return
	}
	_, params, err := mime.ParseMediaType(contentType)
	boundary := params["boundary"]
	if err != nil || len(params) != 1 || len(boundary) == 0 || len(boundary) > 70 || strings.ContainsAny(boundary, ";\"\r\n") {
		respond(w, 400, nil)
		return
	}
	if rc := a.reserve(client.Name); rc != 200 {
		respond(w, rc, nil)
		return
	}
	defer a.release(client.Name)
	tmp, err := os.CreateTemp(".", "upload-")
	if err != nil {
		respond(w, 503, nil)
		return
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	s := Submission{Owner: client.Name, Key: key, Profile: "auto", Track: -1, Path: tmp.Name()}
	h := sha256.New()
	dst := bufio.NewWriterSize(io.MultiWriter(tmp, h), transferChunk)
	src := formReader{
		src:      http.MaxBytesReader(w, r.Body, r.ContentLength),
		deadline: transferDeadline{set: http.NewResponseController(w).SetReadDeadline, end: time.Now().Add(30 * time.Minute)},
	}
	if rc := readUpload(&src, boundary, r.ContentLength, a.cfg.MaxInput, dst, client, &s); rc != 200 {
		respond(w, rc, nil)
		return
	}
	if dst.Flush() != nil || tmp.Sync() != nil || tmp.Close() != nil {
		respond(w, 503, nil)
		return
	}
	s.SHA = hex.EncodeToString(h.Sum(nil))
	status, id, state := a.submit(s)
	if status == 202 {
		w.Header().Set("Location", "/v1/tasks/"+id)
	}
	respond(w, status, map[string]string{"task_id": id, "status": state})
}

// Single range only. Unsigned arithmetic accepts oversized end offsets and
// suffix lengths while rejecting overflow, signs, reversed and empty ranges.
func audioBounds(value string, size int64) (int64, int64, bool) {
	unit, span, _ := strings.Cut(value, "=")
	if !strings.EqualFold(unit, "bytes") || size <= 0 {
		return 0, 0, false
	}
	lo, hi, ok := strings.Cut(span, "-")
	if !ok {
		return 0, 0, false
	}
	var first uint64
	last := uint64(size - 1)
	if lo == "" {
		n, err := strconv.ParseUint(hi, 10, 64)
		if err != nil || n == 0 {
			return 0, 0, false
		}
		if n < uint64(size) {
			first = uint64(size) - n
		}
	} else {
		var err error
		first, err = strconv.ParseUint(lo, 10, 64)
		if err != nil || first > last {
			return 0, 0, false
		}
		if hi != "" {
			end, err := strconv.ParseUint(hi, 10, 64)
			if err != nil || end < first {
				return 0, 0, false
			}
			last = min(last, end)
		}
	}
	return int64(first), int64(last), true
}

type audioWriter struct {
	dst      io.Writer
	deadline transferDeadline
}

func (s *audioWriter) Write(p []byte) (int, error) {
	s.deadline.tick()
	return s.dst.Write(p)
}

func serveAudio(w http.ResponseWriter, r *http.Request, file *os.File, info *Audio) {
	size := info.Size
	if size <= 0 || len(info.SHA) != 64 {
		respond(w, 500, nil)
		return
	}
	tag := `"` + info.SHA + `"`
	first, last := int64(0), size-1
	status := 200
	if len(r.Header.Values("Range")) > 0 && (len(r.Header.Values("If-Range")) == 0 || r.Header.Get("If-Range") == tag) {
		var ok bool
		first, last, ok = audioBounds(r.Header.Get("Range"), size)
		if !ok {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
			respond(w, 416, nil)
			return
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", first, last, size))
		status = 206
	}
	length := last - first + 1
	w.Header().Set("Content-Type", info.MIME)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", info.Filename))
	w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("ETag", tag)
	w.WriteHeader(status)
	dst := audioWriter{dst: w, deadline: transferDeadline{set: http.NewResponseController(w).SetWriteDeadline, end: time.Now().Add(30 * time.Minute)}}
	n, err := io.CopyBuffer(&dst, io.NewSectionReader(file, first, length), make([]byte, transferChunk))
	if err != nil || n != length {
		panic(http.ErrAbortHandler)
	}
}
