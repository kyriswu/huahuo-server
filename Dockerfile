# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:26.12.1-bookworm-slim
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS audio-libav
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libc6-dev libseccomp-dev make nasm pkg-config xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /libav
# Official release verified with signing key FCF986EA15E6E293A5644F10B4322F04D67658D8.
ADD --checksum=sha256:d9b593bb2ba93d4b50f74177e0cdcd41747e708596367deed0c30348a71dd176 \
    https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz /tmp/libav.tar.xz
RUN tar -xJf /tmp/libav.tar.xz --strip-components=1 && rm /tmp/libav.tar.xz \
    && ./configure --prefix=/opt/libav --enable-static --disable-shared \
        --enable-small --disable-debug --disable-autodetect --disable-network \
        --disable-doc --disable-programs --disable-everything \
        --disable-avdevice --disable-swscale --disable-postproc --enable-ffmpeg \
        --enable-demuxer=mov,wav,aac,mp3,ogg,flac,matroska \
        --enable-decoder=aac,mp3,flac,opus,vorbis,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le \
        --enable-parser=aac,mpegaudio,flac,opus,vorbis \
        --enable-encoder=pcm_s16le --enable-muxer=wav,pcm_s16le --enable-protocol=file,pipe \
        --enable-filter=aformat,anull,aresample,atrim \
        --extra-cflags='-ffunction-sections -fdata-sections' \
    && make -j"$(nproc)" install

FROM audio-libav AS audio-extractor-build
WORKDIR /native
COPY native/audio-extractor/main.c native/audio-extractor/media.c native/audio-extractor/media.h ./
RUN gcc -std=c17 -Os -Wall -Wextra -Wformat=2 -Werror=implicit-function-declaration \
        -fstack-protector-strong -D_FORTIFY_SOURCE=2 -D_FILE_OFFSET_BITS=64 \
        -ffunction-sections -fdata-sections -static -s -Wl,--gc-sections,-z,relro,-z,now \
        -I/opt/libav/include main.c media.c \
        $(PKG_CONFIG_PATH=/opt/libav/lib/pkgconfig pkg-config --static --libs \
            libavformat libavcodec libswresample libavutil libseccomp) \
        -o /audio-extract \
    && dpkg-query -W -f='${source:Package} ${source:Version}\n' \
        libc6-dev libseccomp-dev libgcc-12-dev > /debian-sources.txt

FROM scratch AS audio-extractor
COPY --from=audio-extractor-build /audio-extract /usr/local/bin/audio-extract
COPY --from=audio-extractor-build /libav/COPYING.LGPLv2.1 /usr/local/share/doc/audio-extract/libav-LGPL-2.1.txt
COPY --from=audio-extractor-build /usr/share/doc/libc6/copyright /usr/local/share/doc/audio-extract/glibc-copyright
COPY --from=audio-extractor-build /usr/share/doc/libseccomp2/copyright /usr/local/share/doc/audio-extract/libseccomp-copyright
COPY --from=audio-extractor-build /usr/share/doc/libgcc-12-dev/copyright /usr/local/share/doc/audio-extract/gcc-copyright
COPY --from=audio-extractor-build /debian-sources.txt /usr/local/share/doc/audio-extract/debian-sources.txt
COPY native/audio-extractor/NOTICE.md /usr/local/share/doc/audio-extract/NOTICE.md
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/audio-extract"]

FROM ${NODE_IMAGE} AS tooling
ARG PNPM_VERSION=10.15.1
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
FROM tooling AS build
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=huahuo-server-pnpm,target=/pnpm-store,sharing=locked \
    pnpm install --frozen-lockfile --store-dir /pnpm-store
COPY tsconfig*.json ./
COPY scripts/clean-build.mjs ./scripts/clean-build.mjs
COPY src ./src
COPY resources ./resources
COPY admin-ui ./admin-ui
COPY shared-ui ./shared-ui
COPY h5-ui ./h5-ui
COPY web-ui ./web-ui
RUN --mount=type=cache,id=huahuo-server-pnpm,target=/pnpm-store,sharing=locked \
    pnpm build && pnpm prune --prod --config.store-dir=/pnpm-store
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN mkdir -p /app/var/storage && chown node:node /app/var/storage
COPY --from=audio-extractor /usr/local/bin/audio-extract /usr/local/bin/audio-extract
COPY --from=audio-libav /opt/libav/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=audio-extractor /usr/local/share/doc/audio-extract/ /usr/local/share/doc/audio-extract/
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/resources ./resources
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node scripts/healthcheck.mjs ./scripts/healthcheck.mjs
COPY --chown=node:node scripts/rag-consistency.mjs ./scripts/rag-consistency.mjs
COPY --chown=node:node scripts/rebuild-world-index.mjs scripts/verify-world-index.mjs ./scripts/
COPY --chown=node:node scripts/release ./scripts/release
USER node
CMD ["node", "--enable-source-maps", "dist/entrypoints/api-server.js"]
