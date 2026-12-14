"""Publish verified test-release milestones to the existing Auth progress card."""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

REPO = "kyriswu/huahuo-server"
REPO_ID = 1415659399
WORKFLOW_ID = 419017189
WORKFLOW = ".github/workflows/test-server-release.yml"
READY = "启用 Node01 实时部署进度"
SENDER = "/etc/huahuo-auth-notify/sender.py"
LABELS = {
    "worker": "Worker", "scheduler": "Scheduler", "api": "API", "admin": "Admin", "h5": "H5", "voiceprint": "Voiceprint",
}
ACTIVITY = {
    "baseline": ("正在核对部署基准", 50),
    "building": ("正在构建镜像", 50),
    "configuration": ("正在核对应用和数据库配置", 53),
    "migration": ("正在执行数据库迁移", 56),
    "verification": ("正在验收数据库和运行依赖", 59),
    "gateway": ("正在检查服务健康", 71),
    "receipt": ("正在核对 K8S 回执", 73),
    "verified": ("等待公网验收", 75),
}


def emit(*values):
    """Append a bounded event without joining the delivery process."""
    path = os.environ.get("HUAHUO_RELEASE_PROGRESS_FILE")
    if path:
        try:
            with open(path, "a", encoding="ascii") as stream:
                stream.write(" ".join(map(str, values)) + "\n")
        except (OSError, UnicodeError):
            pass


def github(path):
    result = subprocess.run(
        ["curl", "--noproxy", "*", "-fsS", "--max-time", "5", "--max-filesize", "2000000",
         "https://api.github.com/repos/" + REPO + path],
        capture_output=True, check=True, timeout=6,
    )
    return json.loads(result.stdout)


def resolve_run(sha, read=github):
    listing = read(f"/actions/workflows/{WORKFLOW_ID}/runs?branch=main&status=in_progress&per_page=10")
    runs = listing["workflow_runs"]
    if listing["total_count"] != len(runs):
        return None
    matches = []
    for run in runs:
        if (run.get("workflow_id") != WORKFLOW_ID or run.get("path") != WORKFLOW
                or run.get("head_branch") != "main" or run.get("event") not in {"workflow_run", "workflow_dispatch"}
                or run.get("status") != "in_progress" or run.get("repository", {}).get("id") != REPO_ID
                or (run.get("head_repository") or {}).get("id") != REPO_ID
                or not re.fullmatch("[0-9a-f]{40}", run.get("head_sha", ""))
                or not all(type(run.get(key)) is int and 0 < run[key] < 2**53 for key in ("id", "run_attempt"))):
            continue
        jobs = read(f"/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=50")
        if jobs["total_count"] != len(jobs["jobs"]):
            continue
        for job in jobs["jobs"]:
            if job.get("status") != "in_progress":
                continue
            steps = {step["name"]: step for step in job.get("steps", [])}
            if (all(steps.get(name, {}).get("conclusion") == "success"
                    for name in (f"发布候选 · {sha}", READY, "Verify trusted main control revision"))
                    and any(name.startswith("执行部署并核对测试 K8") and step.get("status") == "in_progress"
                            for name, step in steps.items())):
                matches.append(run)
    return matches[0] if len(matches) == 1 else None


def card(run, sha, action, percent, selection, ready_for_public, failed):
    rollout = ("✅ 部署到测试 K8S · 已通过" if ready_for_public else
               "❌ 部署到测试 K8S · 失败" if failed else "🔵 部署到测试 K8S · 进行中")
    timeline = "\n".join(("✅ 发布条件核对 · 已通过", "✅ 集群和权限核对 · 已通过",
                          rollout, "⚪ 公开入口验收 · 待开始"))
    elements = [
        {"tag": "markdown", "content": timeline},
        {"tag": "markdown", "element_id": "release_activity", "content": f"**{'❌' if failed else '⏳'} {action}**"},
    ]
    if selection:
        elements.append({"tag": "markdown", "content": "**发布范围** " + " · ".join(LABELS[role] for role in selection)})
    elements.append({"tag": "markdown", "content":
                     f"[部署记录](https://github.com/{REPO}/actions/runs/{run['id']}/attempts/{run['run_attempt']})"})
    count = {"name": "进度", "value": percent / 100}
    ring = {"tag": "chart", "height": "48px", "preview": False, "chart_spec": {
        "type": "circularProgress", "background": "transparent", "padding": 0, "data": {"values": [count]},
        "valueField": "value", "categoryField": "name", "seriesField": "name",
        "radius": 0.94, "outerRadius": 0.94, "innerRadius": 0.76, "cornerRadius": 3,
        "axes": [{"orient": "angle", "visible": False}, {"orient": "radius", "visible": False}],
        "progress": {"style": {"fill": "#3370ff"}}, "track": {"style": {"fill": "rgba(100,106,115,0.24)"}},
        "tooltip": {"visible": False}, "legends": {"visible": False}}}
    column = {"tag": "column", "width": "weighted", "weight": 1, "vertical_align": "center",
              "padding": "12px 0px 12px 12px", "vertical_spacing": "4px", "elements": [
                  {"tag": "markdown", "text_size": "heading", "content":
                   "**<font color='blue'>花火服务端 · 测试部署</font>** "
                   "<text_tag color='neutral'>huahuo-server</text_tag> <text_tag color='blue'>test</text_tag>"},
                  {"tag": "div", "text": {"tag": "plain_text", "content": f"分支 test · 提交 {sha[:7]}", "text_color": "blue"}}]}
    # Center the 16px notation line inside the 48px chart with zero spacing between them.
    meter = {"tag": "column", "width": "68px", "vertical_align": "center", "padding": "12px 16px 12px 0px",
             "vertical_spacing": "0px",
             "elements": [ring, {"tag": "div", "margin": "-32px 0px 16px 0px", "text": {
                 "tag": "plain_text", "content": f"{percent}%", "text_size": "notation",
                 "text_align": "center", "text_color": "blue"}}]}
    return {"schema": "2.0", "config": {"update_multi": True, "summary": {"content": "花火服务端 · 测试部署"}},
            "header": {}, "body": {"padding": "0px", "vertical_spacing": "0px", "elements": [
                {"tag": "column_set", "flex_mode": "none", "background_style": "blue-50", "columns": [column, meter]},
                {"tag": "column_set", "flex_mode": "none", "columns": [
                    {"tag": "column", "width": "weighted", "weight": 1, "padding": "12px 16px",
                     "vertical_spacing": "8px", "elements": elements}]}]}}


def send(payload):
    # Use precisely the installed sender and its ordinary notification identity.
    code = (
        "import base64,runpy,sys; from pathlib import Path; "
        "m=runpy.run_path(sys.argv[1]); "
        "p=m['decode_payload'](base64.urlsafe_b64encode(sys.stdin.buffer.read(12000)).decode().rstrip('=')); "
        "r=m['send'](p['card'],m['receipt_key'](p),Path(sys.argv[1]).with_name('endpoint').read_text().strip(),p['progress']); "
        "print(r['deliveryId'])"
    )
    result = subprocess.run(
        ["/usr/sbin/runuser", "-u", "huahuo-notify", "--", "/usr/bin/python3", "-I", "-c", code, SENDER],
        input=json.dumps(payload, ensure_ascii=False).encode(), stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=5,
    )
    receipt = result.stdout.decode("ascii", errors="ignore").strip()
    if result.returncode == 0 and re.fullmatch(r"om_[A-Za-z0-9_-]{1,128}", receipt):
        print(f"NODE01_CARD_UPDATE_ACCEPTED {receipt}", flush=True)
    else:
        print("NODE01_CARD_UPDATE_UNCONFIRMED", flush=True)


def consume(stream, run, sha, deliver=send, *, clock=time.time, pause=time.sleep):
    deadline = clock() + 5100
    action, percent = ACTIVITY["baseline"]
    selection, completed = (), set()
    ready_for_public = failed = False
    previous = None
    sequence = 0
    stop = False
    while not stop and clock() < deadline:
        for line in stream:
            fields = line.split()
            if not fields:
                continue
            event, *args = fields
            if event == "end":
                stop = True
            elif event == "failed":
                action, failed = f"{action}失败，等待发布结果确认", True
            elif event in ACTIVITY:
                action, step_percent = ACTIVITY[event]
                percent = max(percent, step_percent)
                ready_for_public = event == "verified"
            elif event == "services" and set(args) <= LABELS.keys():
                selection = tuple(dict.fromkeys(args))
            elif len(args) == 1 and args[0] in selection:
                role = args[0]
                if event == "changing":
                    action = f"正在更新 {LABELS[role]}"
                    percent = max(percent, 62 + (8 * len(completed) // len(selection)))
                elif event == "checked":
                    completed.add(role)
        snapshot = (action, percent, selection, ready_for_public, failed)
        if snapshot != previous:
            previous = snapshot
            sequence = max(sequence + 1, int(clock() * 1000))
            payload = {"repository": REPO, "repositoryId": REPO_ID, "runId": run["id"], "attempt": run["run_attempt"],
                       "sha": run["head_sha"], "conclusion": "in_progress",
                       "progress": {"sequence": sequence, "percent": percent, "final": False},
                       "card": card(run, sha, action, percent, selection, ready_for_public, failed)}
            try:
                deliver(payload)
            except (OSError, subprocess.SubprocessError):
                print("NODE01_CARD_UPDATE_UNCONFIRMED", flush=True)
        if not stop:
            pause(0.4)


def main():
    sha, journal = sys.argv[1:]
    if not re.fullmatch("[0-9a-f]{40}", sha):
        return
    try:
        run = resolve_run(sha)
        if run:
            with Path(journal).open(encoding="ascii") as stream:
                consume(stream, run, sha)
        else:
            print("NODE01_CARD_RUN_NOT_CONFIRMED", flush=True)
    except (KeyError, ValueError, OSError, subprocess.SubprocessError):
        print("NODE01_CARD_PROGRESS_UNAVAILABLE", flush=True)


if __name__ == "__main__":
    main()
