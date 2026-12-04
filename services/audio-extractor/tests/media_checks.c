#define _POSIX_C_SOURCE 200809L
#include "app.h"
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "media test failed at line %d: %s\n", __LINE__, #condition); \
        exit(1); \
    } \
} while (0)

static size_t fd_count(void)
{
    DIR *dir = opendir("/proc/self/fd");
    CHECK(dir);
    size_t n = 0;
    while (readdir(dir)) ++n;
    CHECK(closedir(dir) == 0);
    return n;
}

typedef struct {
    const char *src, *out, *profile, *error, *codec;
    int64_t max_bytes, max_ms;
} Case;

static void test(const Case *c)
{
    Options opt = {.track = -1, .max_ms = c->max_ms, .max_bytes = c->max_bytes};
    snprintf(opt.profile, sizeof(opt.profile), "%s", c->profile);
    Media m;
    int in = open(c->src, O_RDONLY);
    int out = open(c->out, O_RDWR | O_CREAT | O_TRUNC, 0600);
    CHECK(in >= 0 && out >= 0);
    extract(in, out, &opt, &m);
    if (strcmp(m.error, c->error)) {
        fprintf(stderr, "%s / %s expected '%s', got '%s'\n",
                c->src, c->profile, c->error, m.error);
        exit(1);
    }
    struct stat st;
    CHECK(fstat(out, &st) == 0);
    CHECK(st.st_size <= c->max_bytes);
    if (c->codec) {
        CHECK(st.st_size > 0);
        CHECK(!strcmp(m.codec, c->codec));
        CHECK(m.track == 0 && m.duration_ms >= 1000 && m.duration_ms <= 1050);
        CHECK(m.transcoded == (strcmp(c->codec, "aac") != 0));
    }
    CHECK(close(out) == 0);
    CHECK(close(in) == 0);
}

int main(void)
{
    const Case cases[] = {
        {"video.mp4", "out.m4a", "copy", "", "aac", 1000000, 2000},
        {"video.mp4", "out.wav", "wav_16k_mono", "", "pcm_s16le", 1000000, 2000},
        {"opus.webm", "out.flac", "auto", "", "flac", 1000000, 2000},
        {"opus.webm", "partial", "copy", "UNSUPPORTED_COPY", NULL, 1000000, 2000},
        {"video.mp4", "partial", "auto", "DURATION_EXCEEDED", NULL, 1000000, 500},
        {"opus.webm", "partial", "auto", "DURATION_EXCEEDED", NULL, 1000000, 500},
        {"video.mp4", "partial", "copy", "OUTPUT_TOO_LARGE", NULL, 512, 2000},
        {"video.mp4", "partial", "wav_16k_mono", "OUTPUT_TOO_LARGE", NULL, 512, 2000},
        {"broken.mp4", "partial", "auto", "INVALID_MEDIA", NULL, 1000000, 2000},
    };
    const size_t n = sizeof(cases) / sizeof(cases[0]);
    /* Exercise the same media module success and error paths repeatedly.
     * LSAN runs on normal process exit. Check descriptor ownership separately. */
    size_t baseline = fd_count();
    for (int run = 0; run < 16; ++run) {
        for (size_t i = 0; i < n; ++i) test(&cases[i]);
        CHECK(fd_count() == baseline);
    }
    printf("Passed %zu in-process media checks.\n", 16 * n);
    return 0;
}
