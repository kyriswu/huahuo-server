#pragma once

#include <stdint.h>

#define MAX_INPUT_BYTES (2LL << 30)
#define MAX_OUTPUT_BYTES (1LL << 30)
#define MAX_DURATION_MS 21600000
#define OUTPUT_RATE 16000

/* Descriptors remain owned by the caller. Returns zero on success. */
int extract_aac_wav(int input, int64_t input_size, int output);
