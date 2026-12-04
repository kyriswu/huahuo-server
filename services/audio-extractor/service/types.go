package main

import (
	"database/sql"
	"os"
	"sync"
	"sync/atomic"
)

type Client struct {
	Name     string `json:"name"`
	Token    string `json:"token"`
	Callback string `json:"callback_url"`
	Secret   string `json:"callback_secret"`
}
type Config struct {
	Clients                                                                []Client
	Workers, WorkerJobs, Timeout, TTL, History, MaxPending, PerOwner, Port int
	MaxInput, MaxOutput, MaxMS                                             int64
	WorkerPath, CAFile, DataDir                                            string
}
type App struct {
	cfg       Config
	db        *sql.DB
	dir       *os.File // locked cwd
	live      atomic.Int32
	stopping  atomic.Bool
	mu        sync.Mutex
	uploading map[string]int
	wake      chan struct{} // buffered Workers
}
type Submission struct {
	Owner, Key, Profile, Callback, SHA, Path string
	Track                                    int
}
type Job struct {
	ID, Owner, Profile string
	Track, Attempt     int
}
type Audio struct {
	Path       string `json:"audio_path"`
	Filename   string `json:"file_name"`
	MIME       string `json:"mime_type"`
	SHA        string `json:"sha256"`
	Codec      string `json:"codec"`
	Size       int64  `json:"size_bytes"`
	Duration   int64  `json:"duration_ms"`
	Track      int    `json:"audio_track"`
	Offset     *int64 `json:"audio_offset_ms"`
	Transcoded bool   `json:"transcoded"`
	Expires    string `json:"expires_at"`
}
type Notice struct {
	ID, Event, Owner, Target, Body string
	Tries                          int
}
