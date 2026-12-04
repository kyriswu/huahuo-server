#!/usr/bin/env python3
"""本地音轨提取客户端。仅依赖 Python 3.9+ 标准库。"""
import argparse
import hashlib
import http.client
import itertools
import json
import os
from pathlib import Path
import re
import tempfile
import uuid

CHUNK = 1024 * 1024
FORMATS = {"audio/mp4": ".m4a", "audio/mpeg": ".mp3",
           "audio/wav": ".wav", "audio/flac": ".flac"}


def save(response, video):
    ext = FORMATS.get(response.headers.get_content_type())
    length = response.headers.get("Content-Length", "")
    expected_sha = response.headers.get("X-Audio-SHA256", "")
    if (ext is None or response.headers.get_content_disposition() != "attachment"
            or response.headers.get_filename() != "audio" + ext
            or not re.fullmatch(r"[0-9]+", length) or int(length) == 0
            or not re.fullmatch(r"[a-f0-9]{64}", expected_sha)):
        raise RuntimeError("服务返回的音频格式或校验信息有误")
    sha = hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=video.parent, prefix=".extract-") as tmp:
        while chunk := response.read(CHUNK):
            tmp.write(chunk)
            sha.update(chunk)
        if tmp.tell() != int(length) or sha.hexdigest() != expected_sha:
            raise RuntimeError("文件大小或 SHA-256 校验失败")
        tmp.flush()
        os.fsync(tmp.fileno())
        for i in itertools.count():
            number = f".{i}" if i else ""
            dest = video.with_name(f"{video.stem}.audio{number}{ext}")
            try:
                os.link(tmp.name, dest)  # Publish atomically without overwriting existing files.
                return dest
            except FileExistsError:
                continue


def check_status(response):
    if response.status == 200:
        return
    hints = {
        401: "调用方令牌不匹配", 413: "视频超过上传上限", 422: "请检查视频和提取参数",
        503: "服务繁忙，请稍后重试", 504: "提取超时",
    }
    code = ""
    if response.headers.get_content_type() == "application/json":
        try:
            value = json.loads(response.read(4096))["error"]["code"]
            if isinstance(value, str) and re.fullmatch(r"[A-Z_]{1,64}", value):
                code = f"（{value}）"
        except (ValueError, TypeError, KeyError, IndexError):
            pass
    raise RuntimeError(f"HTTP {response.status}{code}，{hints.get(response.status, '请检查服务日志')}")


def extract(token, video, args):
    boundary = uuid.uuid4().hex
    fields = {"profile": args.profile}
    if args.track is not None:
        fields["audio_track"] = args.track
    prefix = "".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
        for key, value in fields.items()
    )
    prefix = (prefix + f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
              'filename="video"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
    suffix = f"\r\n--{boundary}--\r\n".encode()
    conn = http.client.HTTPConnection("127.0.0.1", 8080, timeout=600)
    try:
        with video.open("rb") as file:
            size = os.fstat(file.fileno()).st_size
            if not size:
                raise RuntimeError("视频文件为空")
            headers = {
                "Authorization": "Bearer " + token,
                "Content-Type": "multipart/form-data; boundary=" + boundary,
                "Content-Length": str(len(prefix) + size + len(suffix)),
            }

            def chunks():
                yield prefix
                left = size
                while left:
                    data = file.read(min(left, CHUNK))
                    if not data:
                        raise RuntimeError("上传期间文件大小发生变化")
                    left -= len(data)
                    yield data
                yield suffix

            print(f"正在上传并提取 {video.name}（{size / CHUNK:.1f} MiB）", flush=True)
            conn.request("POST", "/v1/extractions", chunks(), headers)
        with conn.getresponse() as response:
            check_status(response)
            return save(response, video)
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path, help="视频路径")
    parser.add_argument("--profile", choices=["auto", "copy", "wav_16k_mono"], default="auto")
    parser.add_argument("--track", type=int, help="从 0 开始的音轨序号，省略时自动选择")
    args = parser.parse_args()
    video = args.video.expanduser().absolute()
    if not video.is_file():
        parser.error("找不到视频文件，请检查路径")
    if args.track is not None and args.track < 0:
        parser.error("音轨序号不能为负数")
    config = Path(__file__).resolve().with_name("clients.json")
    token = json.loads(config.read_text("utf-8"))[0]["token"]
    if not isinstance(token, str) or not re.fullmatch(r"[!-~]{16,256}", token):
        raise RuntimeError("clients.json 中的令牌格式无效")
    dest = extract(token, video, args)
    print(f"校验通过，已保存到 {dest}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit("已停止本地客户端。")
    except ConnectionError:
        raise SystemExit("本地服务连接失败，请检查容器是否运行，以及视频是否超出上传上限。")
    except (OSError, RuntimeError, http.client.HTTPException) as exc:
        raise SystemExit(f"提取未完成。{exc}")
    except (ValueError, TypeError, IndexError, KeyError):
        raise SystemExit("调用方配置或服务响应格式有误。")
