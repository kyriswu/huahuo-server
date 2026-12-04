//go:build linux && (amd64 || arm64)

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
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

// Only allow known format tuples and error codes into HTTP headers and events.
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
	audio := &Audio{Path: "/v1/tasks/" + j.ID + "/audio", Filename: "audio." + ext, MIME: mime,
		Codec: codec, Track: track, Duration: duration, Transcoded: transcoded == 1}
	if hasOffset == 1 {
		audio.Offset = &offset
	}
	return audio, ""
}

type worker struct {
	app    *App
	cmd    *exec.Cmd
	conn   *net.UnixConn
	exited chan struct{}
	jobs   int
	owner  string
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
	cfg := &w.app.cfg
	cmd := exec.CommandContext(ctx, cfg.WorkerPath, strconv.Itoa(os.Getpid()), strconv.FormatInt(cfg.MaxOutput, 10), strconv.Itoa(cfg.WorkerJobs))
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
	w.exited = make(chan struct{})
	w.app.live.Add(1)
	go func(done chan struct{}) {
		cmd.Wait()
		close(done)
	}(w.exited)
	return nil
}

func (w *worker) retire() {
	if w.cmd == nil {
		return
	}
	w.cmd.Process.Kill()
	w.conn.Close()
	<-w.exited
	w.app.live.Add(-1)
	*w = worker{app: w.app}
}

func (w *worker) dispatch(j *Job, in, out *os.File) (*Audio, string) {
	cfg := &w.app.cfg
	payload := encodeJob(j, cfg)
	rights := syscall.UnixRights(int(in.Fd()), int(out.Fd()))
	if err := w.conn.SetDeadline(time.Now().Add(time.Duration(cfg.Timeout) * time.Second)); err != nil {
		return nil, workerCrash
	}
	n, oob, err := w.conn.WriteMsgUnix(payload[:], rights, nil)
	if err != nil || n != len(payload) || oob != len(rights) {
		return nil, workerCrash
	}
	var reply [outcomeBytes]byte
	n, _, flags, _, err := w.conn.ReadMsgUnix(reply[:], nil)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return nil, "PROCESSING_TIMEOUT"
	}
	if err != nil || n == 0 {
		return nil, workerCrash
	}
	if flags&(syscall.MSG_TRUNC|syscall.MSG_CTRUNC) != 0 {
		return nil, protocolError
	}
	return decodeOutcome(reply[:n], j, cfg)
}

func (w *worker) process(ctx context.Context, j *Job) (*Audio, string) {
	if j.Attempt > 2 {
		return nil, workerCrash
	}
	if w.jobs > 0 && w.owner != j.Owner {
		w.retire()
		if err := w.start(ctx); err != nil {
			return nil, workerCrash
		}
	}
	in, err := os.OpenFile("in-"+j.ID, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, storageError
	}
	defer in.Close()
	tmp := fmt.Sprintf("tmp-%s-%d", j.ID, j.Attempt)
	out, err := os.OpenFile(tmp, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, storageError
	}
	defer os.Remove(tmp)
	defer out.Close()
	w.owner = j.Owner
	w.jobs++
	audio, code := w.dispatch(j, in, out)
	if code != "" || w.jobs >= w.app.cfg.WorkerJobs {
		w.retire()
	}
	if code != "" {
		return nil, code
	}

	// Muxers can seek back to rewrite headers. Hash from byte zero after all writes.
	info, err := out.Stat()
	if err != nil || info.Size() < 1 || info.Size() > w.app.cfg.MaxOutput {
		return nil, storageError
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.NewSectionReader(out, 0, info.Size()))
	if err != nil || n != info.Size() || out.Sync() != nil || out.Close() != nil {
		return nil, storageError
	}
	audio.Size = n
	audio.SHA = hex.EncodeToString(hash.Sum(nil))
	if ctx.Err() != nil {
		return nil, workerCrash
	}
	if os.Rename(tmp, "out-"+j.ID) != nil || w.app.dir.Sync() != nil {
		return nil, storageError
	}
	return audio, ""
}

func (a *App) schedule(ctx context.Context) {
	// PR_SET_PDEATHSIG tracks the spawning Linux thread. Keep that thread
	// alive until its worker has been reaped, even when the pool is idle.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	w := worker{app: a}
	defer w.retire()
	for ctx.Err() == nil {
		if w.cmd == nil {
			if err := w.start(ctx); err != nil {
				if ctx.Err() != nil {
					return
				}
				log.Printf("worker startup: %v", err)
				select {
				case <-time.After(time.Second):
				case <-ctx.Done():
					return
				}
				continue
			}
		}
		select {
		case <-w.exited:
			w.retire()
			continue
		default:
		}
		j := a.claim()
		if j == nil {
			select {
			case <-ctx.Done():
				return
			case <-w.exited:
			case <-a.wake:
			}
			continue
		}
		audio, code := w.process(ctx, j)
		if ctx.Err() == nil {
			a.finish(j, audio, code)
		} // Interrupted jobs remain running for startup recovery.
	}
}
