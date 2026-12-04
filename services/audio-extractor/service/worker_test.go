package main

import (
	"encoding/binary"
	"testing"
)

func TestEncodeJob(t *testing.T) {
	j := Job{ID: "task_123", Profile: "wav_16k_mono", Attempt: 2, Track: -1}
	cfg := Config{MaxOutput: 1 << 34, MaxMS: 21600000}
	b := encodeJob(&j, &cfg)
	le := binary.LittleEndian
	if len(b) != 104 || le.Uint32(b[:4]) != 1 || le.Uint32(b[4:8]) != 2 ||
		string(b[8:17]) != "task_123\x00" || int32(le.Uint32(b[56:60])) != -1 ||
		string(b[60:73]) != "wav_16k_mono\x00" || le.Uint32(b[84:88]) != 0 ||
		le.Uint64(b[88:96]) != 1<<34 || le.Uint64(b[96:104]) != 21600000 {
		t.Fatal("encoded job does not match v1 C ABI")
	}
}

func TestDecodeOutcome(t *testing.T) {
	j := Job{ID: "task_123", Profile: "copy", Attempt: 2, Track: 1}
	cfg := Config{MaxMS: 1000}
	h := encodeJob(&j, &cfg)
	var reply [216]byte
	copy(reply[:56], h[:56])
	copy(reply[104:], "m4a")
	copy(reply[116:], "aac")
	copy(reply[148:], "audio/mp4")
	le := binary.LittleEndian
	le.PutUint32(reply[188:], 1)
	le.PutUint32(reply[196:], 1)
	le.PutUint64(reply[200:], 1000)
	offset := int64(-23)
	le.PutUint64(reply[208:], uint64(offset))
	a, code := decodeOutcome(reply[:], &j, &cfg)
	if code != "" || a == nil || a.Offset == nil || *a.Offset != offset || a.Duration != 1000 || a.Transcoded {
		t.Fatal(a, code)
	}
	for name, pos := range map[string]int{
		"version": 0, "attempt": 4, "task": 8, "unknown error": 56, "ext": 104, "codec": 116,
		"mime": 148, "track": 188, "transcoded": 192, "has_offset": 196, "duration": 200, "offset": 215,
	} {
		b := reply
		b[pos]++
		if _, code := decodeOutcome(b[:], &j, &cfg); code != protocolError {
			t.Errorf("accepted invalid %s", name)
		}
	}
	if _, code := decodeOutcome(reply[:4], &j, &cfg); code != protocolError {
		t.Error("accepted truncated reply")
	}
	copy(reply[56:], "NO_AUDIO_TRACK")
	if a, code := decodeOutcome(reply[:], &j, &cfg); a != nil || code != "NO_AUDIO_TRACK" {
		t.Error("lost media error")
	}
}
