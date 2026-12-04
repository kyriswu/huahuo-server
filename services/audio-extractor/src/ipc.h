#pragma once
#include "app.h"
// Private protocol between two binaries built and released together.
#define PROTOCOL 1
typedef struct {
    int version, attempt;
    char id[IDLEN];
    Options opt;
} Job;
typedef struct {
    int version, attempt;
    char id[IDLEN];
    Media media;
} Outcome;

// service/worker.go encodes version 1 explicitly. Fail closed on ABI drift.
#include <stddef.h>
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "Worker IPC requires little-endian byte order"
#endif
_Static_assert(PROTOCOL == 1 && sizeof(int) == 4 && IDLEN == 48, "IPC protocol mismatch");
_Static_assert(sizeof(Job) == 104 && offsetof(Job, version) == 0 && offsetof(Job, attempt) == 4 &&
                   offsetof(Job, id) == 8 && offsetof(Job, opt.track) == 56 &&
                   offsetof(Job, opt.profile) == 60 && sizeof(((Options *)0)->profile) == 24 &&
                   offsetof(Job, opt.max_bytes) == 88 && offsetof(Job, opt.max_ms) == 96,
               "IPC job layout mismatch");
_Static_assert(sizeof(Outcome) == 216 && offsetof(Outcome, version) == 0 &&
                   offsetof(Outcome, attempt) == 4 && offsetof(Outcome, id) == 8 &&
                   offsetof(Outcome, media.error) == 56 && offsetof(Outcome, media.ext) == 104 &&
                   offsetof(Outcome, media.codec) == 116 && offsetof(Outcome, media.mime) == 148 &&
                   offsetof(Outcome, media.track) == 188 &&
                   offsetof(Outcome, media.transcoded) == 192 &&
                   offsetof(Outcome, media.has_offset) == 196 &&
                   offsetof(Outcome, media.duration_ms) == 200 &&
                   offsetof(Outcome, media.offset_ms) == 208,
               "IPC result layout mismatch");
