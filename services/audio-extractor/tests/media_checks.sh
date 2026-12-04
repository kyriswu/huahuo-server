#!/bin/sh
# Run from the project root in a Linux dev/test image. Keep sanitizers out of
# production workers, where ASan's virtual address space exceeds RLIMIT_AS.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gcc -std=c17 -D_FILE_OFFSET_BITS=64 -Wall -Wextra -g -O1 -fno-omit-frame-pointer \
    -fsanitize=address,undefined -fno-sanitize-recover=all -Isrc \
    tests/media_checks.c src/media.c -o "$tmp/check" \
    $(pkg-config --cflags --libs libavformat libavcodec libavutil libswresample)
cd "$tmp"

fixture() {
    ffmpeg -nostdin -v error \
        -f lavfi -i color=size=96x64:rate=8:duration=1.024 \
        -f lavfi -i sine=frequency=440:sample_rate=48000:duration=1.024 \
        -ac 2 -threads 1 "$@"
}
fixture -c:v libx264 -preset ultrafast -c:a aac video.mp4
fixture -c:v libvpx -deadline realtime -c:a libopus opus.webm
printf 'malformed media contents' > broken.mp4
ASAN_OPTIONS=detect_leaks=1:halt_on_error=1 \
    UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 ./check

# Independently verify copied compressed payload and transcode output shape.
for src in video.mp4 out.m4a; do
    ffmpeg -nostdin -v error -i "$src" -map 0:a:0 -c:a copy \
        -f hash -hash sha256 - > "$src.hash"
done
cmp video.mp4.hash out.m4a.hash
python3 - <<'PY'
import json
import subprocess

for name, rate, channels in [('out.wav', 16000, 1), ('out.flac', 48000, 2)]:
    info = subprocess.check_output(['ffprobe', '-v', 'error', '-show_streams', '-of', 'json', name])
    stream, = json.loads(info)['streams']
    assert int(stream['sample_rate']) == rate and stream['channels'] == channels
    assert stream['sample_fmt'] == 's16'
    pcm = subprocess.check_output(['ffmpeg', '-nostdin', '-v', 'error', '-i', name, '-f', 's16le', '-'])
    assert len(pcm) == rate * 1024 // 1000 * channels * 2, (name, len(pcm))
print('Passed AAC payload and decoded tail sample checks.')
PY
