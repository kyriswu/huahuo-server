"""Private HTTP interface for the stateless CPU speaker service."""

import asyncio
import hmac
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager

import anyio
from python_multipart.exceptions import MultipartParseError
from starlette.applications import Starlette
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from engine import AudioError, DecodeTimeout, Engine
from matching import match


MAX_BODY_BYTES = 8 * 1024 * 1024
MAX_OPTIONS_BYTES = 64 * 1024
UPLOAD_TIMEOUT_SECONDS = 15
INFERENCE_UNHEALTHY_SECONDS = 25
INFERENCE_RESTART_SECONDS = 45
logger = logging.getLogger("voiceprint")


class RequestError(Exception):
    def __init__(self, status, code):
        self.status = status
        self.code = code


def response(data, status=200, **headers):
    return JSONResponse(data, status_code=status, headers={"Cache-Control": "no-store", **headers})


async def read_input(request: Request, recognition: bool):
    media_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    if media_type != "multipart/form-data":
        raise RequestError(415, "multipart_required")
    length = request.headers.get("content-length")
    if length is not None:
        if not length.isascii() or not length.isdecimal() or len(length) > 12:
            raise RequestError(400, "invalid_content_length")
        if int(length) > MAX_BODY_BYTES:
            raise RequestError(413, "request_too_large")

    async def chunks():
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > MAX_BODY_BYTES:
                raise RequestError(413, "request_too_large")
            yield chunk

    parser = MultiPartParser(request.headers, chunks(), max_files=1, max_fields=int(recognition),
                             max_part_size=MAX_OPTIONS_BYTES)
    # The bounded stream also covers requests without Content-Length.
    parser.spool_max_size = MAX_BODY_BYTES
    try:
        async with asyncio.timeout(UPLOAD_TIMEOUT_SECONDS):
            form = await parser.parse()
    except ClientDisconnect:
        raise RequestError(400, "upload_interrupted") from None
    except (MultiPartException, MultipartParseError, ValueError):
        raise RequestError(400, "invalid_multipart") from None
    try:
        expected = {"audio", "options"} if recognition else {"audio"}
        if set(form.keys()) != expected or len(form.multi_items()) != len(expected):
            raise RequestError(422, "invalid_fields")
        audio = form["audio"]
        if not isinstance(audio, UploadFile) or not audio.size:
            raise RequestError(422, "invalid_audio")
        options = {}
        if recognition:
            try:
                if not isinstance(form["options"], str):
                    raise ValueError()
                options = json.loads(form["options"])
            except (ValueError, RecursionError):
                raise RequestError(422, "invalid_options") from None
            if not isinstance(options, dict) or set(options) != {"candidates", "threshold", "margin"}:
                raise RequestError(422, "invalid_options")
        return await audio.read(), options
    finally:
        await form.close()


def infer(engine, audio, options, recognition, app_sample, trace_id):
    sample = engine.extract(audio, enrollment=not recognition, app_sample=app_sample, trace_id=trace_id)
    metadata = {"modelId": engine.model_id, "durationMs": sample.duration_ms, "speechMs": sample.speech_ms}
    if not recognition:
        return {**metadata, "dimension": engine.dimension, "vector": sample.vector}
    try:
        decision = match(sample.vector, options["candidates"], engine.model_id,
                         options["threshold"], options["margin"])
    except ValueError as exc:
        code = str(exc).lower()
        raise RequestError(409 if code == "incompatible_model" else 422, code) from None
    return {**metadata, **decision}


async def process(request: Request, recognition: bool):
    state = request.app.state
    supplied = request.headers.get("authorization", "").encode("latin-1")
    if not hmac.compare_digest(supplied, state.bearer):
        return response({"code": "unauthorized"}, 401, **{"WWW-Authenticate": "Bearer"})
    try:
        state.slot.acquire_nowait()
    except anyio.WouldBlock:
        return response({"code": "busy"}, 429, **{"Retry-After": "1"})
    try:
        audio, options = await read_input(request, recognition)
        app_sample = not recognition and request.headers.get("x-voiceprint-app-sample") == "true"
        trace_id = request.headers.get("x-trace-id", "")
        if not re.fullmatch(r"[A-Za-z0-9._:-]{6,96}", trace_id):
            trace_id = None
        state.inference_started = time.monotonic()
        watchdog = asyncio.get_running_loop().call_later(INFERENCE_RESTART_SECONDS, restart_stalled_worker)
        try:
            result = await anyio.to_thread.run_sync(infer, state.engine, audio, options, recognition, app_sample, trace_id)
        finally:
            watchdog.cancel()
            state.inference_started = None
        return response(result)
    except RequestError as exc:
        return response({"code": exc.code}, exc.status)
    except DecodeTimeout:
        return response({"code": "decoder_timeout"}, 503)
    except AudioError as exc:
        return response({"code": exc.code}, 422)
    except TimeoutError:
        return response({"code": "upload_timeout"}, 408)
    finally:
        state.slot.release()


async def embeddings(request: Request):
    return await process(request, recognition=False)


async def recognitions(request: Request):
    return await process(request, recognition=True)


def restart_stalled_worker():
    # A native inference cannot be safely cancelled. Uvicorn supervises its worker processes.
    logger.error("Restarting stalled voiceprint worker")
    os._exit(70)


def stalled(request: Request):
    started = request.app.state.inference_started
    return started is not None and time.monotonic() - started >= INFERENCE_UNHEALTHY_SECONDS


async def health(request: Request):
    if stalled(request):
        return response({"status": "stalled"}, 503)
    return response({"status": "ok"})


async def ready(request: Request):
    engine = getattr(request.app.state, "engine", None)
    if stalled(request):
        return response({"status": "stalled"}, 503)
    if engine is None:
        return response({"status": "starting"}, 503)
    return response({"status": "ready", "modelId": engine.model_id, "dimension": engine.dimension})


async def server_error(request: Request, exc: Exception):
    # Avoid logging audio, templates, candidate IDs or upstream error payloads.
    logger.error("Voiceprint request failed (%s)", type(exc).__name__)
    return response({"code": "internal_error"}, 500)


def create_app(engine_factory=Engine):
    @asynccontextmanager
    async def lifespan(application):
        token = os.environ.get("VOICEPRINT_API_TOKEN", "")
        if not token.isascii() or not token.isprintable() or not token.strip() or any(c.isspace() for c in token):
            raise RuntimeError("Set VOICEPRINT_API_TOKEN to a non-empty ASCII bearer token")
        application.state.bearer = ("Bearer " + token).encode("ascii")
        application.state.inference_started = None
        application.state.slot = anyio.Semaphore(1)
        path = os.environ.get("VOICEPRINT_MODEL_PATH", "/opt/voiceprint/model.onnx")
        application.state.engine = await anyio.to_thread.run_sync(engine_factory, path)
        try:
            yield
        finally:
            application.state.engine = None

    return Starlette(routes=[
        Route("/healthz", health),
        Route("/readyz", ready),
        Route("/v1/embeddings", embeddings, methods=["POST"]),
        Route("/v1/recognitions", recognitions, methods=["POST"]),
    ], lifespan=lifespan, exception_handlers={500: server_error})


app = create_app()
