ARG VOICEPRINT_BUILD_SOURCE=official
# BuildKit prunes the unused source. Both names resolve to the same pinned upstream index.
FROM docker.io/library/python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS python-official
FROM docker.devtool.uk/library/python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS python-beijing
FROM python-${VOICEPRINT_BUILD_SOURCE} AS base

FROM base AS model
ARG VOICEPRINT_BUILD_SOURCE
COPY model_lock.py /tmp/model_lock.py
RUN timeout --kill-after=5s 180s python /tmp/model_lock.py /opt/voiceprint/model.onnx "$VOICEPRINT_BUILD_SOURCE"

FROM base
ARG VOICEPRINT_BUILD_SOURCE
ARG TARGETARCH
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
RUN --mount=type=cache,id=voiceprint-apt-lists-${VOICEPRINT_BUILD_SOURCE}-${TARGETARCH},target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,id=voiceprint-apt-archives-${VOICEPRINT_BUILD_SOURCE}-${TARGETARCH},target=/var/cache/apt/archives,sharing=locked \
    set -eu; \
    case "$VOICEPRINT_BUILD_SOURCE" in \
      official) ;; \
      beijing) sed -i 's|https\?://deb\.debian\.org/|https://mirrors.aliyun.com/|g' /etc/apt/sources.list.d/debian.sources ;; \
      *) exit 2 ;; \
    esac; \
    mv /etc/apt/apt.conf.d/docker-clean /tmp/voiceprint-apt-clean; \
    printf '%s\n' 'Acquire::Retries "1";' 'Acquire::http::Timeout "20";' 'Acquire::https::Timeout "20";' \
      >/etc/apt/apt.conf.d/89voiceprint-download; \
    timeout --kill-after=5s 180s apt-get update --error-on=any; \
    timeout --kill-after=5s 900s apt-get install -y --no-install-recommends ffmpeg; \
    rm -f /etc/apt/apt.conf.d/89voiceprint-download; \
    mv /tmp/voiceprint-apt-clean /etc/apt/apt.conf.d/docker-clean
WORKDIR /opt/voiceprint
COPY requirements.txt requirements-linux.lock ./
RUN set -eu; \
    case "$VOICEPRINT_BUILD_SOURCE" in \
      official) index=https://pypi.org/simple ;; \
      beijing) index=https://mirrors.aliyun.com/pypi/simple ;; \
      *) exit 2 ;; \
    esac; \
    timeout --kill-after=5s 300s python -m pip --isolated --disable-pip-version-check install \
      --retries 1 --timeout 20 --no-cache-dir --only-binary=:all: --require-hashes \
      --index-url "$index" -c requirements.txt -r requirements-linux.lock; \
    python -m pip check
COPY --from=model /opt/voiceprint/model.onnx ./model.onnx
COPY app.py engine.py matching.py model_lock.py MODEL-NOTICE ./
USER 10001:10001
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-access-log", "--no-proxy-headers"]
