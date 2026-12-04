package main

import "sync/atomic"

type Client struct {
	Name  string `json:"name"`
	Token string `json:"token"`
}

type Config struct {
	Clients                    []Client
	Workers, Timeout, Port     int
	MaxInput, MaxOutput, MaxMS int64
	WorkerPath, DataDir        string
}

type App struct {
	cfg      Config
	stopping atomic.Bool
	slots    chan struct{}
}

type Job struct {
	ID, Profile    string
	Track, Attempt int
}

type Audio struct {
	Filename, MIME, SHA, Codec string
	Size, Duration             int64
	Track                      int
	Offset                     *int64
	Transcoded                 bool
}
