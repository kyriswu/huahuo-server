#!/usr/bin/env python3
"""本地音轨提取客户端。仅依赖 Python 3.9+ 标准库。"""
import argparse
from contextlib import contextmanager
import hashlib
import http.client
import itertools
import json
import os
from pathlib import Path
import re
import tempfile
import time
import uuid

CHUNK = 1024 * 1024
TASKS = "/v1/tasks"


@contextmanager
def request(token, path, body=None, headers=None, expected=200):
    conn = http.client.HTTPConnection("127.0.0.1", 8080, timeout=120)
    headers = dict(headers or {}, Authorization="Bearer " + token)
    try:
        conn.request("GET" if body is None else "POST", path, body, headers)
        with conn.getresponse() as response:
            if response.status != expected:
                hint = {401: "调用方令牌不匹配", 410: "结果已消费或过期",
                        413: "视频超过上传上限", 422: "请检查参数",
                        429: "队列已满", 503: "服务暂时无法接单"}
                raise RuntimeError(f"HTTP {response.status}，{hint.get(response.status, '请检查服务日志')}")
            yield response
    finally:
        conn.close()


def upload(token, video, args):
    boundary = uuid.uuid4().hex
    fields = {"profile": args.profile}
    if args.track is not None:
        fields["audio_track"] = args.track
    prefix = "".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'
        for k, v in fields.items()
    )
    prefix = (prefix + f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
              'filename="video"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
    suffix = f"\r\n--{boundary}--\r\n".encode()
    with video.open("rb") as f:
        size = os.fstat(f.fileno()).st_size
        if not size:
            raise RuntimeError("视频文件为空")
        headers = {"Content-Type": "multipart/form-data; boundary=" + boundary,
                   "Content-Length": str(len(prefix) + size + len(suffix)),
                   "Idempotency-Key": uuid.uuid4().hex}
        def chunks():
            yield prefix
            left = size
            while left:
                data = f.read(min(left, CHUNK))
                if not data:
                    raise RuntimeError("上传期间文件大小发生变化")
                left -= len(data)
                yield data
            yield suffix
        print(f"正在上传 {video.name}（{size / CHUNK:.1f} MiB）", flush=True)
        with request(token, TASKS, chunks(), headers, 202) as response:
            return json.load(response)["task_id"]


def save(token, path, video, info):
    ext = Path(info["file_name"]).suffix
    if ext not in (".m4a", ".mp3", ".wav", ".flac"):
        raise RuntimeError("服务返回了未知音频格式")
    sha = hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=video.parent, prefix=".extract-") as tmp:
        with request(token, path + "/audio") as response:
            while chunk := response.read(CHUNK):
                tmp.write(chunk)
                sha.update(chunk)
        if tmp.tell() != info["size_bytes"] or sha.hexdigest() != info["sha256"]:
            raise RuntimeError("文件大小或 SHA-256 校验失败，未发送 ACK")
        tmp.flush()
        os.fsync(tmp.fileno())
        for i in itertools.count():
            number = f".{i}" if i else ""
            dest = video.with_name(f"{video.stem}.audio{number}{ext}")
            try:
                os.link(tmp.name, dest)  # Atomic publish without overwriting existing files.
                return dest
            except FileExistsError:
                continue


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
    task_id = upload(token, video, args)
    path = TASKS + "/" + task_id
    print(f"任务 {task_id}，等待处理完成…", flush=True)
    while True:
        with request(token, path) as response:
            if json.load(response)["status"] in ("succeeded", "failed"):
                break
        time.sleep(0.5)
    with request(token, path + "/result") as response:
        event = json.load(response)
    if event["error"]:
        raise RuntimeError("提取失败，错误码 " + event["error"]["code"])
    dest = save(token, path, video, event["result"])
    print(f"校验通过，已保存到 {dest}", flush=True)
    ack = json.dumps({"event_id": event["event_id"]}).encode()
    with request(token, path + "/ack", ack, {"Content-Type": "application/json"}):
        print("已确认消费（ACK）")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit("已停止本地客户端。已提交的任务仍可能继续运行。")
    except ConnectionError:
        raise SystemExit("本地服务连接失败，请检查容器是否运行，以及视频是否超出上传上限。")
    except (OSError, RuntimeError, http.client.HTTPException) as exc:
        raise SystemExit(f"调用未完成，请检查任务状态与本地文件。{exc}")
    except (ValueError, TypeError, IndexError, KeyError):
        raise SystemExit("调用方配置或服务响应格式有误。")
