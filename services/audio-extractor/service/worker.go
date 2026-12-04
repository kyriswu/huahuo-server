//go:build linux && (amd64 || arm64)

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

// The v1 wire layout is checked by static assertions in src/ipc.h.
// No Go struct layout, unsafe pointer or libav binding crosses this boundary.
const (
	jobBytes      = 104
	outcomeBytes  = 216
	protocolError = "WORKER_PROTOCOL"
	workerCrash   = "WORKER_CRASH"
	storageError  = "STORAGE_ERROR"
	workerTimeout = "PROCESSING_TIMEOUT"
)

func encodeJob(j *Job, cfg *Config) [jobBytes]byte {
	var b [jobBytes]byte
	le := binary.LittleEndian
	le.PutUint32(b[:4], 1)
	le.PutUint32(b[4:8], uint32(j.Attempt))
	copy(b[8:56], j.ID)
	le.PutUint32(b[56:60], uint32(j.Track))
	copy(b[60:84], j.Profile)
	le.PutUint64(b[88:96], uint64(cfg.MaxOutput))
	le.PutUint64(b[96:104], uint64(cfg.MaxMS))
	return b
}

// Only allow known format tuples and error codes into the response.
func decodeOutcome(b []byte, j *Job, cfg *Config) (*Audio, string) {
	header := encodeJob(j, cfg)
	if len(b) != outcomeBytes || !bytes.Equal(b[:56], header[:56]) {
		return nil, protocolError
	}
	cstr := func(v []byte) string {
		if end := bytes.IndexByte(v, 0); end >= 0 {
			return string(v[:end])
		}
		return "?"
	}
	switch code := cstr(b[56:104]); code {
	case "":
	case "NO_AUDIO_TRACK", "AUDIO_TRACK_NOT_FOUND", "DURATION_EXCEEDED", "UNSUPPORTED_COPY",
		"UNSUPPORTED_CODEC", "PROCESSING_FAILED", "OUTPUT_TOO_LARGE", "IO_ERROR", "INVALID_MEDIA", storageError:
		return nil, code
	default:
		return nil, protocolError
	}
	ext, codec, mime := cstr(b[104:116]), cstr(b[116:148]), cstr(b[148:188])
	le := binary.LittleEndian
	track := int(le.Uint32(b[188:192]))
	transcoded := le.Uint32(b[192:196])
	hasOffset := le.Uint32(b[196:200])
	duration := int64(le.Uint64(b[200:208]))
	offset := int64(le.Uint64(b[208:216]))
	if track > 65535 || (j.Track >= 0 && track != j.Track) || duration <= 0 || duration > cfg.MaxMS ||
		hasOffset > 1 || (hasOffset == 1 && (offset < -86400000 || offset > 86400000)) {
		return nil, protocolError
	}
	copyOK := (j.Profile == "auto" || j.Profile == "copy") && transcoded == 0
	switch {
	case copyOK && ext == "m4a" && codec == "aac" && mime == "audio/mp4":
	case copyOK && ext == "mp3" && codec == "mp3" && mime == "audio/mpeg":
	case j.Profile == "auto" && transcoded == 1 && ext == "flac" && codec == "flac" && mime == "audio/flac":
	case j.Profile == "wav_16k_mono" && transcoded == 1 && ext == "wav" && codec == "pcm_s16le" && mime == "audio/wav":
	default:
		return nil, protocolError
	}
	audio := &Audio{Filename: "audio." + ext, MIME: mime,
		Codec: codec, Track: track, Duration: duration, Transcoded: transcoded == 1}
	if hasOffset == 1 {
		audio.Offset = &offset
	}
	return audio, ""
}

type worker struct {
	cfg  *Config
	cmd  *exec.Cmd
	conn *net.UnixConn
}

func (w *worker) start(ctx context.Context) error {
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_SEQPACKET|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	parent := os.NewFile(uintptr(pair[0]), "parent")
	child := os.NewFile(uintptr(pair[1]), "child")
	socket, err := net.FileConn(parent)
	parent.Close() // FileConn owns a duplicate
	if err != nil {
		child.Close()
		return err
	}
	cmd := exec.CommandContext(ctx, w.cfg.WorkerPath, strconv.Itoa(os.Getpid()), strconv.FormatInt(w.cfg.MaxOutput, 10), "1")
	cmd.Env = []string{"LANG=C", "OPENBLAS_NUM_THREADS=1"}
	cmd.Stdin = child
	err = cmd.Start()
	child.Close()
	if err != nil {
		socket.Close()
		return err
	}
	var ready [2]byte
	socket.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := socket.Read(ready[:])
	if err != nil || n != 1 || ready[0] != 'R' {
		socket.Close()
		cmd.Process.Kill()
		cmd.Wait()
		return errors.New("worker handshake failed")
	}
	w.cmd = cmd
	w.conn = socket.(*net.UnixConn)
	return nil
}

func (w *worker) retire() {
	if w.cmd == nil {
		return
	}
	w.conn.Close()
	w.cmd.Process.Kill()
	w.cmd.Wait()
}

func (w *worker) dispatch(ctx context.Context, j *Job, in, out *os.File) (*Audio, string) {
	payload := encodeJob(j, w.cfg)
	rights := syscall.UnixRights(int(in.Fd()), int(out.Fd()))
	deadline, _ := ctx.Deadline()
	if err := w.conn.SetDeadline(deadline); err != nil {
		return nil, workerCrash
	}
	n, oob, err := w.conn.WriteMsgUnix(payload[:], rights, nil)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return nil, workerTimeout
	}
	if err != nil || n != len(payload) || oob != len(rights) {
		return nil, workerCrash
	}
	var reply [outcomeBytes]byte
	n, _, flags, _, err := w.conn.ReadMsgUnix(reply[:], nil)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return nil, workerTimeout
	}
	if err != nil || n == 0 {
		return nil, workerCrash
	}
	if flags&(syscall.MSG_TRUNC|syscall.MSG_CTRUNC) != 0 {
		return nil, protocolError
	}
	return decodeOutcome(reply[:n], j, w.cfg)
}

func (a *App) verifyWorker(ctx context.Context) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	w := worker{cfg: &a.cfg}
	defer w.retire()
	return w.start(ctx)
}

func (a *App) process(ctx context.Context, job *Job, in, out *os.File) (*Audio, string) {
	// PR_SET_PDEATHSIG tracks the spawning Linux thread, which must stay
	// alive while the single-job worker runs.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	w := worker{cfg: &a.cfg}
	if err := w.start(ctx); err != nil {
		return nil, workerFailure(ctx)
	}
	audio, code := w.dispatch(ctx, job, in, out)
	w.retire()
	if ctx.Err() != nil {
		return nil, workerFailure(ctx)
	}
	if code != "" {
		return nil, code
	}
	// Muxers can seek back to rewrite headers. Hash the completed bytes.
	info, err := out.Stat()
	if err != nil || info.Size() < 1 || info.Size() > a.cfg.MaxOutput {
		return nil, storageError
	}
	hash := sha256.New()
	n, err := io.Copy(hash, &contextReader{ctx: ctx, src: io.NewSectionReader(out, 0, info.Size())})
	if ctx.Err() != nil {
		return nil, workerFailure(ctx)
	}
	if err != nil || n != info.Size() {
		return nil, storageError
	}
	audio.Size = n
	audio.SHA = hex.EncodeToString(hash.Sum(nil))
	return audio, ""
}

func workerFailure(ctx context.Context) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return workerTimeout
	}
	return workerCrash
}

type contextReader struct {
	ctx context.Context
	src io.Reader
}

func (r *contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.src.Read(p)
}
