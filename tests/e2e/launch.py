#!/usr/bin/env python3
"""Run the bootstrap e2e test on the Barbecue build node with one command.

    python3 tests/e2e/launch.py            # from anywhere; prints the job log, exits with the job's code
    python3 tests/e2e/launch.py --dry-run  # only print the dccs_run arguments

Images come from the *_IMAGE defaults in .env.example (never from .env).
Fresh random API keys and passwords are generated for every run.
"""

import json
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MCP = ["python3", str(ROOT / "scripts/dev/dccs-mcp.py")]
WORKSPACE = "bootstrap"


def images():
    found = dict(re.findall(r"^(\w+)_IMAGE=(\S+)", (ROOT / ".env.example").read_text(), re.M))
    return {k.lower(): v for k, v in found.items()}


def arguments():
    img = images()
    keys = {app: secrets.token_hex(16) for app in ("radarr", "sonarr", "prowlarr")}
    lsio = {"PUID": "1000", "PGID": "1000", "TZ": "Etc/UTC"}

    def arr(app):
        p = app.upper()
        return {"name": app, "image": img[app], "env": dict(lsio, **{
            f"{p}__AUTH__APIKEY": keys[app], f"{p}__AUTH__METHOD": "Forms",
            f"{p}__AUTH__REQUIRED": "DisabledForLocalAddresses"})}

    return {
        "command": "sh tests/e2e/run_e2e.sh",
        # Deluge runs in the job container itself: a job may have at most 5 sidecars.
        "image": img["deluge"],
        "workspace": WORKSPACE,
        "wait_secs": 1500,
        "timeout_secs": 1700,
        "env": {
            # The image's s6 init resets the environment of the command unless this is set.
            "S6_KEEP_ENV": "1",
            "RADARR_API_KEY": keys["radarr"], "SONARR_API_KEY": keys["sonarr"], "PROWLARR_API_KEY": keys["prowlarr"],
            "DELUGE_PASSWORD": secrets.token_hex(16), "ADMIN_PASSWORD": secrets.token_urlsafe(18),
        },
        "services": [
            arr("radarr"), arr("sonarr"), arr("prowlarr"),
            {"name": "jellyfin", "image": img["jellyfin"], "env": {"TZ": "Etc/UTC"}},
            {"name": "seerr", "image": img["seerr"], "env": {"TZ": "Etc/UTC", "LOG_LEVEL": "info"}},
        ],
    }


def mcp(tool, args):
    out = subprocess.run(MCP + ["call", tool, json.dumps(args)], cwd=ROOT, capture_output=True, text=True)
    return out.stdout + out.stderr


def print_script_output(job):
    """Print the job log up to the sidecar logs that the node appends at the end."""
    log, offset = "", 0
    while True:
        out = mcp("dccs_logs", {"job_id": job, "offset": offset, "max_bytes": 100000})
        m = re.search(r"\[next_offset=(\d+), eof=(\w+)\]\s*$", out)
        log += out[: m.start()] if m else out
        if not m or m.group(2) == "true":
            break
        offset = int(m.group(1))
    start = log.find("[ls.io-init] done.")
    end = log.find("[barbecue] --- last lines of service")
    print(log[start if start >= 0 else 0 : end if end >= 0 else None])
    print(log[log.rfind("[barbecue] "):] if end >= 0 else "", flush=True)


def main():
    args = arguments()
    if "--dry-run" in sys.argv:
        print(json.dumps(args, indent=1))
        return 0
    out = mcp("dccs_run", args)
    print(out.splitlines()[0] if out.strip() else out, flush=True)
    m = re.search(r"job (\w+): (\w+)", out)
    if m and m.group(2) not in ("queued", "running"):
        print_script_output(m.group(1))
    while True:
        m = re.search(r"job (\w+): (\w+)", out)
        if not m:
            print(out, flush=True)
            return 1
        job, state = m.groups()
        if state not in ("queued", "running"):
            return 0 if state == "succeeded" else 1
        time.sleep(30)
        out = mcp("dccs_job", {"job_id": job, "tail_bytes": 200})
        print(out.splitlines()[0], flush=True)
        if not re.search(r"job \w+: (queued|running)", out):
            print_script_output(job)


if __name__ == "__main__":
    sys.exit(main())
