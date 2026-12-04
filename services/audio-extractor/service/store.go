package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"os"
	"strings"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// Keep the original C service's database, event bodies, and file names intact.
// The data directory is exclusively locked. mu serializes changes that span
// a SQL statement and a filesystem operation, or several SQL statements.
// Each durable state transition itself is a single atomic SQL write.
const schema = `
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL,
    profile TEXT, track INTEGER, sha TEXT, callback TEXT,
    state TEXT DEFAULT 'queued', attempt INTEGER DEFAULT 0,
    created INTEGER DEFAULT(unixepoch()), started INTEGER, ended INTEGER,
    expires INTEGER, event TEXT, body TEXT, notify TEXT DEFAULT 'none',
    tries INTEGER DEFAULT 0, last_http INTEGER, due INTEGER,
    consumed TEXT DEFAULT '', cleaned INTEGER DEFAULT 0, UNIQUE(owner,key)
);
CREATE INDEX IF NOT EXISTS cleanup ON jobs(cleaned,ended);
CREATE INDEX IF NOT EXISTS queue ON jobs(state);
CREATE INDEX IF NOT EXISTS outbox ON jobs(notify,due);
CREATE INDEX IF NOT EXISTS expiry ON jobs(consumed,expires);
`

func (a *App) initStore() {
	var err error
	a.db, err = sql.Open("sqlite3", "file:tasks.db?_journal_mode=WAL&_synchronous=FULL")
	if err != nil {
		log.Fatal("open database: ", err)
	}
	a.db.SetMaxOpenConns(1)
	a.exec(schema)
	a.exec("UPDATE jobs SET state='queued' WHERE state='running'")
	a.recoverFiles()
	a.collect()
}

// Do not acknowledge new work or publish events if state cannot be persisted.
func (a *App) exec(query string, args ...any) {
	if _, err := a.db.Exec(query, args...); err != nil {
		log.Fatal("database write: ", err)
	}
}

func scan(row *sql.Row, dest ...any) bool {
	err := row.Scan(dest...)
	if err == sql.ErrNoRows {
		return false
	}
	if err != nil {
		log.Fatal("database read: ", err)
	}
	return true
}

func (a *App) scalar(query string, args ...any) int {
	var n int
	scan(a.db.QueryRow(query, args...), &n)
	return n
}

func newID(prefix string) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		log.Fatal(err)
	}
	return prefix + hex.EncodeToString(b[:])
}

func unlinkFile(name string) bool {
	if err := syscall.Unlink(name); err != nil && err != syscall.ENOENT {
		log.Printf("cannot unlink %q: %v", name, err)
		return false
	}
	return true
}

func (a *App) recoverFiles() {
	// Read in batches; the volume can hold many results waiting for ACK.
	dir, err := os.Open(".")
	if err != nil {
		log.Fatal(err)
	}
	defer dir.Close()
	for {
		names, err := dir.Readdirnames(256)
		if err != nil && err != io.EOF {
			log.Fatal(err)
		}
		for _, name := range names {
			var discard bool
			switch {
			case strings.HasPrefix(name, "upload-"), strings.HasPrefix(name, "tmp-task_"):
				discard = true
			case strings.HasPrefix(name, "in-task_"):
				discard = a.scalar("SELECT 1 FROM jobs WHERE id=? AND state='queued'", name[3:]) == 0
			case strings.HasPrefix(name, "out-task_"):
				discard = a.scalar("SELECT 1 FROM jobs WHERE id=? AND state='succeeded' AND consumed=''", name[4:]) == 0
			}
			if discard && !unlinkFile(name) {
				log.Fatal("orphan cleanup failed")
			}
		}
		if err == io.EOF {
			return
		}
	}
}

func (a *App) collect() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.exec("UPDATE jobs SET consumed='expired',body=NULL WHERE consumed='' AND expires<=unixepoch()")
	rows, err := a.db.Query("SELECT id FROM jobs WHERE consumed!='' AND cleaned=0 LIMIT 100")
	if err != nil {
		log.Fatal(err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			log.Fatal(err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		log.Fatal(err)
	}
	rows.Close()
	for _, id := range ids {
		if unlinkFile("out-"+id) && unlinkFile("in-"+id) {
			a.exec("UPDATE jobs SET cleaned=1 WHERE id=?", id)
		}
	}
	a.exec("DELETE FROM jobs WHERE cleaned=1 AND ended<=unixepoch()-?", a.cfg.History)
}

func (a *App) capacity() bool {
	pending := a.scalar("SELECT count(*) FROM jobs WHERE state IN ('queued','running')")
	uploads := 0
	for _, count := range a.uploading {
		uploads += count
	}
	if a.stopping.Load() || uploads+pending >= a.cfg.MaxPending {
		return false
	}
	need := int64(uploads+1)*(a.cfg.MaxInput+a.cfg.MaxOutput) + int64(pending)*a.cfg.MaxOutput + (64 << 20)
	var stat syscall.Statfs_t
	if syscall.Fstatfs(int(a.dir.Fd()), &stat) != nil {
		return false
	}
	return stat.Bavail*uint64(stat.Bsize) >= uint64(need)
}

// Keep downloads and ACKs routed when the upload queue is full, disk space is
// low or the last worker is being replaced. Startup already waits for a worker.
func (a *App) ready(ctx context.Context) bool {
	if a.stopping.Load() || a.db.PingContext(ctx) != nil {
		return false
	}
	info, err := a.dir.Stat()
	return err == nil && info.IsDir()
}

func (a *App) hasCapacity() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.live.Load() > 0 && a.capacity()
}

func (a *App) reserve(owner string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	active := a.scalar("SELECT count(*) FROM jobs WHERE owner=? AND state IN ('queued','running')", owner)
	if a.uploading[owner]+active >= a.cfg.PerOwner {
		return 429
	}
	if !a.capacity() {
		return 503
	}
	a.uploading[owner]++
	return 200
}

func (a *App) release(owner string) {
	a.mu.Lock()
	a.uploading[owner]--
	a.mu.Unlock()
}

func (a *App) signalJob() {
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

func (a *App) submit(s Submission) (int, string, string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	var id, state, profile, callback, sha string
	var track int
	row := a.db.QueryRow("SELECT id,state,profile,track,callback,sha FROM jobs WHERE owner=? AND key=?", s.Owner, s.Key)
	if scan(row, &id, &state, &profile, &track, &callback, &sha) {
		if profile != s.Profile || track != s.Track || callback != s.Callback || sha != s.SHA {
			return 409, "", ""
		}
		return 202, id, state
	}

	// The uploader has already synced and closed the file. Publish the name
	// before committing the job. On a crash, recovery removes orphaned input.
	id = newID("task_")
	dest := "in-" + id
	if err := os.Rename(s.Path, dest); err != nil {
		return 503, "", ""
	}
	if err := a.dir.Sync(); err != nil {
		unlinkFile(dest)
		return 503, "", ""
	}
	a.exec("INSERT INTO jobs(id,owner,key,profile,track,callback,sha) VALUES(?,?,?,?,?,?,?)",
		id, s.Owner, s.Key, s.Profile, s.Track, s.Callback, s.SHA)
	a.signalJob()
	return 202, id, "queued"
}

func utcDate(seconds int64) any {
	if seconds == 0 {
		return nil
	}
	return time.Unix(seconds, 0).UTC().Format(time.RFC3339)
}

func (a *App) task(owner, id, action, event string) (int, any, *os.File) {
	a.mu.Lock()
	defer a.mu.Unlock()
	row := a.db.QueryRow(`SELECT state,coalesce(event,''),coalesce(body,''),consumed,
	    coalesce(expires,0),created,coalesce(started,0),coalesce(ended,0),
	    notify,tries,coalesce(last_http,0),attempt FROM jobs WHERE id=? AND owner=?`, id, owner)
	var state, eventID, body, consumed, notify string
	var expires, created, started, ended int64
	var tries, lastHTTP, attempt int
	if !scan(row, &state, &eventID, &body, &consumed, &expires, &created, &started, &ended, &notify, &tries, &lastHTTP, &attempt) {
		return 404, nil, nil
	}
	if consumed == "" && expires != 0 && expires <= time.Now().Unix() {
		consumed = "expired"
	}
	switch {
	case action == "status":
		stage := state
		if state == "running" {
			stage = "processing"
		}
		available := eventID != "" && consumed == ""
		if consumed == "" {
			consumed = "pending"
		} else if notify == "pending" {
			notify = "stopped"
		}
		return 200, map[string]any{
			"task_id": id, "status": state, "stage": stage, "consumption": consumed,
			"created_at": utcDate(created), "started_at": utcDate(started),
			"finished_at": utcDate(ended), "expires_at": utcDate(expires),
			"attempt": attempt, "result_available": available,
			"callback": map[string]any{"status": notify, "attempts": tries, "last_http_status": lastHTTP},
		}, nil
	case eventID == "":
		return 409, nil, nil
	case action == "ack":
		if event != eventID {
			return 409, nil, nil
		}
		if consumed == "expired" {
			return 410, nil, nil
		}
		a.exec("UPDATE jobs SET consumed='ack',body=NULL WHERE id=?", id)
		return 200, map[string]any{"task_id": id, "event_id": event, "acknowledged": true}, nil
	case consumed != "":
		return 410, nil, nil
	case action == "result":
		// Return the stored bytes, including C json-c escape sequences.
		return 200, json.RawMessage(body), nil
	case action == "audio" && state == "succeeded":
		// Open under the lock so ACK / expiry cannot race the open.
		var evt struct{ Result *Audio }
		if json.Unmarshal([]byte(body), &evt) != nil || evt.Result == nil || evt.Result.Size <= 0 {
			log.Fatal("invalid stored event")
		}
		f, err := os.OpenFile("out-"+id, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err == nil {
			if st, err := f.Stat(); err == nil && st.Mode().IsRegular() && st.Size() == evt.Result.Size {
				return 200, evt.Result, f
			}
			f.Close()
		}
		log.Printf("missing or damaged file %s", id)
		return 503, nil, nil
	default:
		return 409, nil, nil
	}
}

func (a *App) claim() *Job {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stopping.Load() {
		return nil
	}
	var j Job
	row := a.db.QueryRow("SELECT id,owner,profile,track,attempt FROM jobs WHERE state='queued' ORDER BY rowid LIMIT 1")
	if !scan(row, &j.ID, &j.Owner, &j.Profile, &j.Track, &j.Attempt) {
		return nil
	}
	j.Attempt++
	a.exec("UPDATE jobs SET state='running',started=unixepoch(),attempt=? WHERE id=?", j.Attempt, j.ID)
	return &j
}

func (a *App) finish(j *Job, audio *Audio, code string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	var key string
	row := a.db.QueryRow("SELECT key FROM jobs WHERE id=? AND attempt=? AND state='running'", j.ID, j.Attempt)
	if !scan(row, &key) {
		log.Printf("ignored stale completion %s attempt=%d", j.ID, j.Attempt)
		return
	}
	if code == "WORKER_CRASH" && j.Attempt < 2 {
		a.exec("UPDATE jobs SET state='queued' WHERE id=?", j.ID)
		a.signalJob()
		return
	}

	state := "succeeded"
	end := time.Now().Unix()
	expires := end + int64(a.cfg.TTL)
	var failure map[string]string
	if code == "" {
		audio.Expires = time.Unix(expires, 0).UTC().Format(time.RFC3339)
		audio.Path = "/v1/tasks/" + j.ID + "/audio"
	} else {
		state = "failed"
		audio = nil
		failure = map[string]string{"code": code, "message": "Audio extraction failed"}
	}
	event := newID("evt_")
	body, err := json.Marshal(map[string]any{
		"task_id": j.ID, "event_id": event, "status": state, "event": "task." + state,
		"idempotency_key": key, "result": audio, "error": failure,
	})
	if err != nil {
		log.Fatal(err)
	}
	a.exec(`UPDATE jobs SET state=?,event=?,body=?,ended=?,expires=?,due=unixepoch(),
	    notify=CASE WHEN callback='' THEN 'none' ELSE 'pending' END WHERE id=?`,
		state, event, string(body), end, expires, j.ID)
	unlinkFile("in-" + j.ID)
	log.Printf("%s attempt=%d status=%s code=%s", j.ID, j.Attempt, state, code)
}

// One delivery goroutine polls the durable outbox. No database lock is held
// across the HTTPS call. A crash before delivered() may cause redelivery.
func (a *App) nextNotice() *Notice {
	var n Notice
	row := a.db.QueryRow(`SELECT id,event,owner,callback,body,tries FROM jobs
	    WHERE notify='pending' AND consumed='' AND due<=unixepoch() AND expires>unixepoch()
	    ORDER BY due LIMIT 1`)
	if !scan(row, &n.ID, &n.Event, &n.Owner, &n.Target, &n.Body, &n.Tries) {
		return nil
	}
	n.Tries++
	return &n
}

func (a *App) delivered(n *Notice, status int) {
	state := "pending"
	if status >= 200 && status < 300 {
		state = "delivered"
	} else if n.Tries >= 10 {
		state = "failed"
	}
	a.exec(`UPDATE jobs SET notify=?,last_http=?,tries=?,due=unixepoch()+?
	    WHERE id=? AND event=? AND consumed='' AND expires>unixepoch()`,
		state, status, n.Tries, 1<<(n.Tries-1), n.ID, n.Event)
}
