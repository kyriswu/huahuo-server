package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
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
	transferLimit = 30 * time.Minute
)

var httpErrors = map[int]string{
	400: "BAD_REQUEST", 401: "UNAUTHORIZED", 404: "NOT_FOUND",
	405: "METHOD_NOT_ALLOWED", 408: "TRANSFER_TIMEOUT",
	411: "LENGTH_REQUIRED", 413: "PAYLOAD_TOO_LARGE",
	415: "UNSUPPORTED_MEDIA_TYPE", 422: "INVALID_ARGUMENT",
	503: "SERVICE_UNAVAILABLE", 504: workerTimeout,
}

func respondError(w http.ResponseWriter, status int, code string) {
	if status == 401 {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	if code == "" {
		code = httpErrors[status]
	}
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code}})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func (a *App) authenticate(auth string) bool {
	scheme, token, _ := strings.Cut(auth, " ")
	if !strings.EqualFold(scheme, "Bearer") || len(token) == 0 || len(token) > 256 {
		return false
	}
	for _, client := range a.cfg.Clients {
		if subtle.ConstantTimeCompare([]byte(token), []byte(client.Token)) == 1 {
			return true
		}
	}
	return false
}

func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	for _, key := range []string{"Authorization", "Content-Length", "Content-Type"} {
		if len(r.Header.Values(key)) > 1 {
			respondError(w, 400, "")
			return
		}
	}
	switch r.URL.Path {
	case "/healthz", "/readyz", "/capacityz":
		w.Header().Set("Allow", "GET")
		switch {
		case r.Method != "GET":
			respondError(w, 405, "")
		case r.URL.Path != "/healthz" && a.stopping.Load():
			respondError(w, 503, "")
		case r.URL.Path == "/capacityz" && len(a.slots) == cap(a.slots):
			respondError(w, 503, "")
		default:
			writeJSON(w, 200, map[string]string{"status": "ok"})
		}
		return
	case "/v1/extractions":
	default:
		respondError(w, 404, "")
		return
	}

	if !a.authenticate(r.Header.Get("Authorization")) {
		respondError(w, 401, "")
		return
	}
	if r.Method != "POST" {
		w.Header().Set("Allow", "POST")
		respondError(w, 405, "")
		return
	}
	a.extract(w, r)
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

func readUpload(src *formReader, boundary string, length, limit int64, file io.Writer, job *Job) int {
	form := multipart.NewReader(src, boundary)
	seen := make(map[string]bool)
	maxField := map[string]int64{"profile": 23, "audio_track": 11}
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
			job.Profile = v
		case "audio_track":
			index, err := strconv.ParseUint(v, 10, 31)
			if err != nil {
				return 422
			}
			job.Track = int(index)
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

// Unlink immediately so the files disappear even if the caller disconnects
// or the process is killed. Pass a separate read-only descriptor for input.
func createScratch(dir string, readOnlyCopy bool) (*os.File, *os.File, error) {
	file, err := os.CreateTemp(dir, ".audio-*")
	if err != nil {
		return nil, nil, err
	}
	var input *os.File
	if readOnlyCopy {
		input, err = os.Open(file.Name())
	}
	if removeErr := os.Remove(file.Name()); err == nil {
		err = removeErr
	}
	if err != nil {
		if input != nil {
			input.Close()
		}
		file.Close()
		return nil, nil, err
	}
	return file, input, nil
}

func (a *App) extract(w http.ResponseWriter, r *http.Request) {
	if len(r.TransferEncoding) != 0 || r.ContentLength < 0 ||
		r.ContentLength == 0 && r.Header.Get("Content-Length") == "" {
		respondError(w, 411, "")
		return
	}
	if r.ContentLength > a.cfg.MaxInput+formOverhead {
		respondError(w, 413, "")
		return
	}
	contentType := r.Header.Get("Content-Type")
	if !strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data;") {
		respondError(w, 415, "")
		return
	}
	_, params, err := mime.ParseMediaType(contentType)
	boundary := params["boundary"]
	if err != nil || len(params) != 1 || len(boundary) == 0 || len(boundary) > 70 || strings.ContainsAny(boundary, ";\"\r\n") {
		respondError(w, 400, "")
		return
	}
	if a.stopping.Load() {
		respondError(w, 503, "")
		return
	}
	select {
	case a.slots <- struct{}{}:
		defer func() { <-a.slots }()
	default:
		respondError(w, 503, "")
		return
	}
	upload, input, err := createScratch(a.cfg.DataDir, true)
	if err != nil {
		respondError(w, 503, storageError)
		return
	}
	defer upload.Close()
	defer input.Close()
	job := Job{ID: "extraction", Profile: "auto", Track: -1, Attempt: 1}
	controller := http.NewResponseController(w)
	src := formReader{
		src:      http.MaxBytesReader(w, r.Body, r.ContentLength),
		deadline: transferDeadline{set: controller.SetReadDeadline, end: time.Now().Add(transferLimit)},
	}
	dst := bufio.NewWriterSize(upload, transferChunk)
	if status := readUpload(&src, boundary, r.ContentLength, a.cfg.MaxInput, dst, &job); status != 200 {
		respondError(w, status, "")
		return
	}
	if dst.Flush() != nil {
		respondError(w, 503, storageError)
		return
	}
	if err := upload.Close(); err != nil {
		respondError(w, 503, storageError)
		return
	}
	output, _, err := createScratch(a.cfg.DataDir, false)
	if err != nil {
		respondError(w, 503, storageError)
		return
	}
	defer output.Close()
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(a.cfg.Timeout)*time.Second)
	defer cancel()
	// The request's response clock starts after the upload and processing.
	_ = controller.SetWriteDeadline(time.Now().Add(time.Duration(a.cfg.Timeout)*time.Second + time.Minute))
	audio, code := a.process(ctx, &job, input, output)
	_ = input.Close()
	if r.Context().Err() != nil {
		return
	}
	if code != "" {
		respondError(w, extractionErrorStatus(code), code)
		return
	}
	serveAudio(w, r, output, audio)
}

func extractionErrorStatus(code string) int {
	switch code {
	case workerTimeout:
		return 504
	case workerCrash, storageError, protocolError:
		return 503
	case "OUTPUT_TOO_LARGE":
		return 413
	default:
		return 422
	}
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
	w.Header().Set("Content-Type", info.MIME)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", info.Filename))
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size, 10))
	w.Header().Set("X-Audio-SHA256", info.SHA)
	if info.Offset != nil {
		w.Header().Set("X-Audio-Offset-Ms", strconv.FormatInt(*info.Offset, 10))
	}
	w.WriteHeader(200)
	dst := audioWriter{dst: w, deadline: transferDeadline{set: http.NewResponseController(w).SetWriteDeadline, end: time.Now().Add(transferLimit)}}
	src := contextReader{ctx: r.Context(), src: io.NewSectionReader(file, 0, info.Size)}
	n, err := io.CopyBuffer(&dst, &src, make([]byte, transferChunk))
	if err != nil || n != info.Size {
		panic(http.ErrAbortHandler)
	}
}
