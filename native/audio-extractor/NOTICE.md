# Worker audio extractor

`audio-extract` statically links libavformat, libavcodec, libswresample and
libavutil from the [FFmpeg 5.1.9 source release](https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz)
under the GNU Lesser General Public License version 2.1 or later. The build uses
the unmodified source with the checksum and configure options in the root
Dockerfile. It enables MOV/MP4 demuxing, AAC decoding, resampling, PCM S16LE
encoding and WAV muxing.

Source for the launcher and the link command are in `native/audio-extractor/`
and the root Dockerfile at the same Server revision as the executable. To rebuild
or relink it, use `docker build --target audio-extractor .` from that revision.
The additional statically linked Debian components and their source package
versions are recorded alongside this notice in `debian-sources.txt`. Their
corresponding source is available from [Debian Snapshot](https://snapshot.debian.org/).

The executable opens a regular input file and a separate empty output file
before installing the Linux seccomp filter. Each conversion is limited to
192 MiB of address space to limit memory usage inside the Worker container.
The conversion has a five-minute limit and accepts files up to 2 GiB.
Its output is 16 kHz mono PCM WAV. Exit status 3 identifies rejected media
and lets the Worker try another encoding. Status 1 indicates a processing
or I/O failure, and status 2 indicates an invalid invocation or local file.
