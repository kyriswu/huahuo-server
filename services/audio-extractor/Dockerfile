FROM debian:bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
    libavformat59 libavcodec59 libavutil57 libswresample4 \
    libseccomp2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM base AS dev
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libc6-dev cmake make pkg-config libavformat-dev libavcodec-dev libavutil-dev \
    libswresample-dev \
    libseccomp-dev ffmpeg python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /src

FROM golang:1.26-bookworm AS toolchain

FROM dev AS build
COPY --from=toolchain /usr/local/go/ /usr/local/go/
ENV PATH="/usr/local/go/bin:${PATH}" CGO_ENABLED=0
COPY go.mod ./

COPY CMakeLists.txt ./
COPY src/ src/
RUN cmake -S . -B /build -DCMAKE_BUILD_TYPE=RelWithDebInfo && cmake --build /build -j2

COPY service/ service/
RUN --mount=type=cache,target=/root/.cache/go-build go build -trimpath -o /build/extractor-api ./service

FROM build AS test
RUN --mount=type=cache,target=/root/.cache/go-build go vet ./service && go test ./service
COPY tests/ tests/
CMD ["sh","-ec","python3 tests/integration.py && sh tests/media_checks.sh"]

FROM base AS production
RUN mkdir /data && chown 10001:10001 /data && chmod 700 /data
COPY --from=build /build/extractor-api /build/extractor-worker /usr/local/bin/
ENV DATA_DIR=/data PORT=8080
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/extractor-api"]
