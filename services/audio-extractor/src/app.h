#pragma once
#include <stdbool.h>
#include <stdint.h>

#define IDLEN 48
typedef struct {
    int track; // -1 automatic
    char profile[24];
    int64_t max_bytes, max_ms;
} Options;
typedef struct {
    char error[48], ext[12], codec[32], mime[40];
    int track, transcoded, has_offset;
    int64_t duration_ms, offset_ms;
} Media;
// Media module. descriptor ownership remains with caller.
void extract(int input, int output, const Options *opt, Media *result);
