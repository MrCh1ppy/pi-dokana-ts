"""Repeatable before/after performance comparison for the installed pi-dokana CLI.

Test-only tooling. It measures a checkout without modifying it:

- one isolated install per revision (`npm pack` + `npm install` into a temp app),
- one fresh HOME/agent/state/workspace/session per trial,
- a fixed Jester -> Alfred -> Explorer conversation driven through a real PTY
  against a loopback model server (no provider traffic, no credentials),
- per-trial Node instrumentation injected only through `NODE_OPTIONS=--import`
  of a preload that the driver writes into its own temp directory. The measured
  tree never receives the preload and no product code observes the benchmark.

Stages are measured on the wall clock of this driver, so they are comparable
across revisions that share the same user-visible conversation. Reported per
stage: p50/p95/p99/max latency, event-loop utilization (ELU) delta, and
process-tree RSS/heap peaks.

Usage:
  python3 scripts/benchmark-workload.py --repo <checkout> --label baseline \
      --trials 5 --out /tmp/bench/baseline.json

The measured checkout must already be built (`npm run typecheck` in that tree)
because the packed tarballs contain `dist/`. npm may reach the registry; set
DOKANA_NPM_CACHE to a prepared cache to stay offline.
"""

from collections import Counter
import argparse
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import statistics
import subprocess
import sys
import tempfile
import termios
import threading
import time
import fcntl
import struct

FORBIDDEN = "test forbidden profile"
DELEGATE = "Authorized read-only investigation of evidence.txt via Alfred and Explorer"
RESUME = "resume verification"
REPORT = "ALFRED-EVIDENCE"
CHILD = "alfred"

# Public startup marker of the standalone CLI:
#   [ready] Dokana ready: <role> root=<id> branch=<leaf|->
READY_LINE = re.compile(r"Dokana ready:\s+(\S+)\s+root=(\S+)\s+branch=(\S+)")

PRELOAD = r"""
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isMainThread, threadId } from 'node:worker_threads';

const threads = () => {
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const match = /^Threads:\s+(\d+)/m.exec(status);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
};

const directory = process.env.DOKANA_BENCH_SAMPLES;
if (directory) {
  const interval = Number(process.env.DOKANA_BENCH_INTERVAL_MS ?? '20');
  const lines = [
    {
      type: 'meta',
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv.slice(1, 4),
      threadId,
      isMainThread,
      startedAt: Date.now(),
      interval,
      threads: threads(),
      node: process.version,
    },
  ];
  let snapshot = performance.eventLoopUtilization();
  let maxRss = process.memoryUsage().rss;
  const sample = () => {
    const next = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(next, snapshot);
    snapshot = next;
    const usage = process.memoryUsage();
    if (usage.rss > maxRss) maxRss = usage.rss;
    lines.push({
      type: 'sample',
      t: Date.now(),
      idle: delta.idle,
      active: delta.active,
      util: delta.utilization,
      rss: usage.rss,
      heapTotal: usage.heapTotal,
      heapUsed: usage.heapUsed,
      external: usage.external,
    });
  };
  const timer = setInterval(sample, interval);
  timer.unref();
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    clearInterval(timer);
    sample();
    const usage = process.memoryUsage();
    lines.push({
      type: 'summary',
      t: Date.now(),
      threads: threads(),
      maxRss,
      exitRss: usage.rss,
      exitHeapUsed: usage.heapUsed,
      uptime: process.uptime(),
    });
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, `pid-${process.pid}-thread-${threadId}.jsonl`),
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    );
  };
  process.on('exit', flush);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      flush();
      process.exit(0);
    });
  }
}
"""


def ready_binding(line):
    """Parse `<role> root=<id> branch=<leaf|->` out of the public ready marker."""
    match = READY_LINE.search(line or "")
    if not match:
        return None
    role, root, branch = match.groups()
    return {"role": role, "root": root, "branch": None if branch == "-" else branch}


class Model(http.server.BaseHTTPRequestHandler):
    """Loopback OpenAI-compatible SSE server scripting one fixed conversation."""

    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == "fixture"
        messages = body["messages"]
        prompt = str(messages[0]["content"])
        last = str(messages[-1]["content"])
        name, args, text = None, {}, None
        if "You are Jester" in prompt:
            self.server.record("jester")
            if RESUME in last:
                assert any("HANDOFF-COMPLETE" in str(m["content"]) for m in messages[:-1])
                text = "RESUME-VERIFIED"
            elif REPORT in last:
                text = "HANDOFF-COMPLETE"
            elif FORBIDDEN in last:
                name, args = "spawn_agent", {"profile": "explorer", "message": "Must not start"}
            elif "Forbidden child profile" in last:
                text = "PROFILE-DENIED"
            elif messages[-1]["role"] == "tool" or "from @" in last:
                text = f"Waiting for {CHILD}."
            else:
                name, args = (
                    "spawn_agent",
                    {"profile": CHILD, "message": "Investigate evidence.txt read-only."},
                )
        elif "You are Alfred" in prompt:
            self.server.record("alfred")
            if "EXPLORER-EVIDENCE" in last:
                text = "ALFRED-EVIDENCE"
            elif messages[-1]["role"] == "tool":
                text = "Waiting for Explorer."
            else:
                name, args = (
                    "spawn_agent",
                    {"profile": "explorer", "message": "Read evidence.txt, do not modify it."},
                )
        elif "You are the Explorer" in prompt:
            self.server.record("explorer")
            if messages[-1]["role"] == "tool":
                assert "loopback fixture" in last
                text = "EXPLORER-EVIDENCE"
            else:
                name, args = "read", {"path": "evidence.txt"}
        else:
            raise AssertionError(("unknown role prompt", prompt[:400]))
        delta = (
            {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call-" + str(len(messages)),
                        "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                ]
            }
            if name
            else {"content": text}
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, reason in [
            ({"role": "assistant", **delta}, None),
            ({}, "tool_calls" if name else "stop"),
        ]:
            self.wfile.write(
                (
                    "data: "
                    + json.dumps(
                        {
                            "id": "local",
                            "model": "fixture",
                            "choices": [{"index": 0, "delta": chunk, "finish_reason": reason}],
                        }
                    )
                    + "\n\n"
                ).encode()
            )
        self.wfile.write(b"data: [DONE]\n\n")


class ModelServer(http.server.ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Model)
        self.counts = Counter()
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def record(self, key):
        with self.lock:
            self.counts[key] += 1

    def reset(self):
        with self.lock:
            self.counts.clear()

    def close(self):
        self.shutdown()
        self.thread.join()
        self.server_close()


class Terminal:
    """Minimal PTY driver with token waits and epoch timestamps."""

    def __init__(self, cmd, cwd, env):
        self.fd, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 160, 0, 0))
            self.started = time.time()
            self.process = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
            )
        finally:
            os.close(slave)
        self.output = b""

    def expect(self, token, timeout=90):
        return self.expect_any([token], timeout)[1]

    def expect_line(self, token, timeout=90):
        """Return (timestamp, matching line) for bindings parsed from startup text."""
        _, stamp, line = self.expect_any([token], timeout)
        return stamp, line

    def expect_any(self, tokens, timeout=90):
        """Wait for the first of several tokens; return (token, timestamp).

        Used only where a revision may commit the child result without rendering
        it on the currently selected entry. The workload itself is unchanged.
        """
        end = time.monotonic() + timeout
        while True:
            # Pick whichever marker really appeared first in the byte stream, not
            # whichever happens to be earlier in `tokens`.
            found = [(self.output.find(token.encode()), token) for token in tokens]
            found = [(index, token) for index, token in found if index >= 0]
            if found:
                index, token = min(found)
                start = self.output.rfind(b"\n", 0, index) + 1
                end = self.output.find(b"\n", index)
                line = self.output[start : end if end >= 0 else len(self.output)]
                self.output = self.output[index + len(token.encode()) :]
                return token, time.time(), line.decode("utf-8", "replace").strip()
            remaining = end - time.monotonic()
            if remaining <= 0 or not select.select([self.fd], [], [], remaining)[0]:
                raise AssertionError((tokens, self.process.poll(), self.output[-3000:]))
            try:
                chunk = os.read(self.fd, 65536)
            except OSError:
                raise AssertionError((tokens, "pty closed", self.output[-3000:]))
            if not chunk:
                raise AssertionError((tokens, "eof", self.output[-3000:]))
            self.output += chunk

    def enter(self, text):
        os.write(self.fd, text.encode() + b"\r")
        return time.time()

    def close(self):
        try:
            if self.process.poll() is None:
                self.enter("/quit")
                end = time.monotonic() + 15
                while self.process.poll() is None and time.monotonic() < end:
                    if select.select([self.fd], [], [], 0.2)[0]:
                        try:
                            os.read(self.fd, 65536)
                        except OSError:
                            break
            self.process.wait(timeout=10)
        finally:
            self.process.kill()
            self.process.wait()
            os.close(self.fd)


def sha256_file(path):
    import hashlib

    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def tarball_identity(tarballs):
    """Identity of a measured build: the exact packed artifacts, not a base HEAD."""
    entries = sorted(
        ({"name": Path(path).name, "sha256": sha256_file(path), "bytes": Path(path).stat().st_size}
         for path in tarballs),
        key=lambda entry: entry["name"],
    )
    joined = "\n".join(f"{entry['name']}:{entry['sha256']}" for entry in entries)
    import hashlib

    return {
        "tarballs": entries,
        "tarball_set_sha256": hashlib.sha256(joined.encode()).hexdigest(),
    }


def gate_pack_hashes(directory):
    if not directory:
        return None
    paths = sorted(Path(directory).resolve().glob("*.tgz"))
    return {path.name: sha256_file(path) for path in paths}


def install(repo, app, npm_cmd="npm", cache=None):
    """Pack both workspaces and install them with stock Pi into an isolated app."""
    npmrc = app.parent / "npmrc"
    npmrc.write_text("")
    env = {
        "HOME": str(app.parent / "install-home"),
        "PATH": os.environ["PATH"],
        # Ignore any user npm configuration without overriding npm's built-in global file.
        "NPM_CONFIG_USERCONFIG": str(npmrc),
    }
    if cache:
        env["NPM_CONFIG_CACHE"] = str(cache)
    Path(env["HOME"]).mkdir(exist_ok=True)
    subprocess.run(
        [
            npm_cmd,
            "pack",
            "--silent",
            "--workspace",
            "@dokana/engine",
            "--workspace",
            "@dokana/extension",
            "--pack-destination",
            str(app),
        ],
        cwd=repo,
        env=env,
        check=True,
    )
    (app / "package.json").write_text('{"private":true,"type":"module"}')
    tarballs = sorted(str(p) for p in app.glob("*.tgz"))
    assert len(tarballs) == 2, tarballs
    npm = [
        npm_cmd,
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "@earendil-works/pi-coding-agent@1.9.0",
        *tarballs,
    ]
    if cache:
        npm.append("--offline")
    subprocess.run(npm, cwd=app, env=env, check=True)
    extension = app / "node_modules/@dokana/extension"
    assert (extension / "dist/agents/catalog.json").is_file() and not extension.is_symlink()
    # Candidate revisions ship a standalone launcher; the legacy revision only has
    # the stock `pi` bin plus the extension loaded through settings.packages.
    standalone = app / "node_modules/.bin/pi-dokana"
    legacy = app / "node_modules/.bin/pi"
    if standalone.is_file():
        return "standalone", standalone, extension, tarballs
    assert legacy.is_file(), legacy
    return "legacy", legacy, extension, tarballs


def trial_environment(repo, app, extension, base, samples, preload, mode):
    """Fresh per-trial dirs plus the measured CLI environment."""
    for name in ("workspace", "agent", "home", "state"):
        (base / name).mkdir(parents=True)
    env = {
        "HOME": str(base / "home"),
        "PATH": os.environ["PATH"],
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "PI_OFFLINE": "1",
        "PI_CODING_AGENT_DIR": str(base / "agent"),
        "PI_DOKANA_AGENT_DIR": str(base / "agent"),
        "PI_DOKANA_STATE_DIR": str(base / "state"),
        # Test-only instrumentation of the measured Node process tree.
        "NODE_OPTIONS": f"--import {preload.as_uri()}",
        "DOKANA_BENCH_SAMPLES": str(samples),
        "DOKANA_BENCH_INTERVAL_MS": "20",
    }
    assets = base / "assets"
    subprocess.run(["cp", "-a", str(extension / "dist/agents"), str(assets)], check=True)
    catalog = assets / "catalog.json"
    config = json.loads(catalog.read_text())
    for role in config["profiles"].values():
        role["model"] = {"provider": "local", "id": "fixture"}
        role["thinking"] = "off"
    catalog.write_text(json.dumps(config))
    env["PI_DOKANA_ASSETS"] = str(assets)
    settings = {
        "defaultProvider": "local",
        "defaultModel": "fixture",
        "defaultThinkingLevel": "off",
        "steeringMode": "all",
        "quietStartup": True,
        "defaultProjectTrust": "always",
    }
    if mode == "legacy":
        # The legacy revision has no standalone launcher; stock Pi must load the
        # installed extension explicitly. The standalone launcher loads it itself.
        settings["packages"] = [str(extension)]
    (base / "agent/settings.json").write_text(json.dumps(settings))
    (base / "workspace/evidence.txt").write_text("loopback fixture")
    return env


def deliveries(session):
    """Count committed Dokana results in the session JSONL (untimed accounting)."""
    if not session.is_file():
        return {"committed": None, "displayed": None}
    entries = [json.loads(line) for line in session.read_text().splitlines() if line.strip()]
    results = [
        entry
        for entry in entries
        if entry.get("type") == "custom_message"
        and entry.get("customType") == "dokana"
        and entry.get("details", {}).get("text") == REPORT
    ]
    return {"committed": len(results), "displayed": sum(bool(e.get("display")) for e in results)}


def measured_trial(repo, app, extension, base, port, server, mode, executable):
    """Run one full trial and return stage timestamps plus workload counters."""
    samples = base / "samples"
    samples.mkdir()
    preload = base / "benchmark-preload.mjs"
    preload.write_text(PRELOAD)
    env = trial_environment(repo, app, extension, base, samples, preload, mode)
    (base / "agent/models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "local": {
                        "api": "openai-completions",
                        "apiKey": "fixture",
                        "baseUrl": f"http://127.0.0.1:{port}/v1",
                        "models": [{"id": "fixture"}],
                    }
                }
            }
        )
    )
    session = base / "root.jsonl"
    cmd = [str(executable), "--session", str(session)]
    cwd = base / "workspace"
    server.reset()
    marks = {"start": time.time()}
    completion = {"marker": "screen", "delegate_turn_available": True}
    term = Terminal(cmd, cwd, env)
    try:
        marks["ready"], ready_line = term.expect_line("Dokana ready")
        completion["binding_open"] = ready_binding(ready_line)
        marks["deny_start"] = term.enter(FORBIDDEN)
        marks["deny_done"] = term.expect("PROFILE-DENIED")
        marks["delegate_start"] = term.enter(DELEGATE)
        # The child result is normally rendered as `ALFRED-EVIDENCE`. A revision
        # that renders only the selected generation may commit it without
        # displaying it, so the same unwrapped workload can also finish on the
        # root's own displayed `HANDOFF-COMPLETE`. No extra keystroke is sent in either case;
        # the fallback is recorded so the comparison stays honest.
        marker, stamp, _ = term.expect_any([REPORT, "HANDOFF-COMPLETE"])
        if marker == REPORT:
            marks["result"] = stamp
            marks["handoff"] = term.expect("HANDOFF-COMPLETE")
        else:
            marks["result"] = None
            marks["handoff"] = stamp
            completion["marker"] = "handoff"
            completion["delegate_turn_available"] = False
    finally:
        term.close()
    marks["closed"] = time.time()
    term = Terminal(cmd, cwd, env)
    try:
        # A minimal standalone host does not replay prior assistant text at
        # startup, so the only marker that is public on both revisions is
        # `Dokana ready`. When a revision does replay the final answer first, the
        # earlier token wins and is recorded, so a changed anchor is visible.
        reopen_marker, stamp, reopen_line = term.expect_any(
            ["Dokana ready", "HANDOFF-COMPLETE"]
        )
        marks["reopen_ready"] = stamp
        completion["binding_reopen"] = ready_binding(reopen_line)
        open_root = (completion.get("binding_open") or {}).get("root")
        reopen_root = (completion.get("binding_reopen") or {}).get("root")
        completion["same_root"] = (
            None if open_root is None or reopen_root is None else open_root == reopen_root
        )
        if completion["same_root"] is False:
            # A reopened `--session` must resolve to the same root; otherwise the
            # resume comparison would be mixing two sessions.
            raise AssertionError(("reopen root changed", open_root, reopen_root))
        completion["reopen_marker"] = (
            "handoff_complete" if reopen_marker == "HANDOFF-COMPLETE" else "dokana_ready"
        )
        completion["prior_final_replayed"] = reopen_marker == "HANDOFF-COMPLETE"
        # History is still proven by the resumed turn, not by startup text.
        marks["resume_start"] = term.enter(RESUME)
        marks["resume_done"] = term.expect("RESUME-VERIFIED")
    finally:
        term.close()
    marks["end"] = time.time()
    # Untimed accounting: verify the delivery was committed, independently of what
    # the selected entry rendered. This is a post-hoc read, not part of any stage.
    completion.update(deliveries(session))
    return marks, dict(server.counts), samples, completion


def load_samples(samples):
    """Read sample files into {pid: [thread entries]}.

    Worker threads inherit `NODE_OPTIONS`, so one process can report several
    threads. Files are keyed by pid + threadId and never collapsed silently.
    """
    pids = {}
    for path in sorted(samples.glob("pid-*.jsonl")):
        entries = [json.loads(line) for line in path.read_text().splitlines()]
        meta = next((e for e in entries if e["type"] == "meta"), None)
        data = [e for e in entries if e["type"] == "sample"]
        summary = next((e for e in entries if e["type"] == "summary"), {})
        if meta and data:
            entry = {"meta": meta, "samples": data, "summary": summary}
            pids.setdefault(meta["pid"], []).append(entry)
    return pids


def window(samples, start_ms, end_ms):
    return [s for s in samples if start_ms <= s["t"] <= end_ms]


def summarize(pids, marks):
    """Derive memory/ELU figures, keeping threads of one process separated.

    `pids` maps pid -> list of per-thread sample entries. RSS is process-wide, so
    threads of the same pid must never be summed; heapUsed is per isolate, so
    summing isolates within one process is meaningful and is reported separately.
    """
    entries = [entry for group in pids.values() for entry in group]
    if not entries:
        return {}
    host = min(entries, key=lambda entry: entry["meta"]["startedAt"])
    start_ms = marks["start"] * 1000
    end_ms = marks["end"] * 1000
    host_window = window(host["samples"], start_ms, end_ms)
    idle = sum(s["idle"] for s in host_window)
    active = sum(s["active"] for s in host_window)
    result = {
        "host_pid": host["meta"]["pid"],
        "host_thread": host["meta"].get("threadId", 0),
        "sampled_processes": len(pids),
        "sampled_threads": len(entries),
        "worker_sample_files": sum(
            1 for entry in entries if not entry["meta"].get("isMainThread", True)
        ),
        "threads": max(
            (entry["meta"].get("threads") or 0 for entry in entries),
            default=0,
        )
        or None,
        "elu": round(active / (idle + active), 4) if idle + active else None,
        # RSS is process-wide and already includes every worker thread.
        "rss_peak_total": max((s["rss"] for s in host_window), default=0),
        # heapUsed is per isolate: this is the main isolate only.
        "main_heap_peak": max((s["heapUsed"] for s in host_window), default=0),
    }
    delegate = window(host["samples"], marks["delegate_start"] * 1000, marks["handoff"] * 1000)
    didle = sum(s["idle"] for s in delegate)
    dactive = sum(s["active"] for s in delegate)
    result["delegate_elu"] = round(dactive / (didle + dactive), 4) if didle + dactive else None
    ready = window(host["samples"], start_ms, marks["ready"] * 1000)
    result["rss_at_ready"] = ready[-1]["rss"] if ready else None
    # Live threads grouped by process: one RSS value per pid, heap summed per isolate.
    ticks = sorted(
        {s["t"] for entry in entries for s in entry["samples"] if start_ms <= s["t"] <= end_ms}
    )
    grace = 3 * 20
    rss_peak = 0
    heap_peak = 0
    worker_heap_peak = 0
    for tick in ticks:
        rss = 0
        heap = 0
        for pid, group in pids.items():
            live_group = []
            for entry in group:
                samples = entry["samples"]
                seen = [s for s in samples if s["t"] <= tick]
                if not seen or samples[-1]["t"] + grace < tick:
                    continue
                live_group.append((entry, seen[-1]))
            if not live_group:
                continue
            main = next(
                (value for entry, value in live_group if entry["meta"].get("isMainThread", True)),
                live_group[0][1],
            )
            rss += main["rss"]
            for entry, value in live_group:
                heap += value["heapUsed"]
                if not entry["meta"].get("isMainThread", True):
                    worker_heap_peak = max(worker_heap_peak, value["heapUsed"])
        rss_peak = max(rss_peak, rss)
        heap_peak = max(heap_peak, heap)
    result["rss_peak_sampled_sum"] = rss_peak
    result["heap_peak_isolates_sum"] = heap_peak
    result["worker_heap_peak"] = worker_heap_peak or None
    return result


def stages(marks):
    screen = marks["result"] is not None
    return {
        "launch_to_ready": marks["ready"] - marks["start"],
        "deny_turn": marks["deny_done"] - marks["deny_start"],
        # Always present: submission to the root answer being displayed. It is not
        # proof of a durable commit (delivery commits are verified separately by the
        # untimed JSONL readback), and it is the one delegation figure comparable
        # when a revision hides the child result (it equals delegate_turn +
        # handoff_tail when the child result is displayed).
        "delegate_window": marks["handoff"] - marks["delegate_start"],
        "delegate_turn": marks["result"] - marks["delegate_start"] if screen else None,
        "handoff_tail": marks["handoff"] - marks["result"] if screen else None,
        "reopen_to_ready": marks["reopen_ready"] - marks["closed"],
        "resume_turn": marks["resume_done"] - marks["resume_start"],
        "trial_total": marks["end"] - marks["start"],
    }


def _fmt(value):
    return "n/a" if value is None else f"{value:.3f}"


def percentile(values, fraction):
    ordered = sorted(values)
    if not ordered:
        return None
    index = min(len(ordered) - 1, max(0, round(fraction * (len(ordered) - 1))))
    return ordered[index]


def aggregate(trials):
    names = list(trials[0]["stages"]) if trials else []
    table = {}
    for name in names:
        values = [t["stages"][name] for t in trials if t["stages"].get(name) is not None]
        if not values:
            table[name] = {"n": 0, "note": "no trial displayed this marker"}
            continue
        table[name] = {
            "n": len(values),
            "p50": round(statistics.median(values), 4),
            "p95": round(percentile(values, 0.95), 4),
            "p99": round(percentile(values, 0.99), 4),
            "max": round(max(values), 4),
            "min": round(min(values), 4),
        }
    memory = {}
    for key in (
        "elu",
        "delegate_elu",
        "rss_at_ready",
        "rss_peak_total",
        "main_heap_peak",
        "rss_peak_sampled_sum",
        "heap_peak_isolates_sum",
        "worker_heap_peak",
        "sampled_processes",
        "sampled_threads",
        "worker_sample_files",
        "threads",
    ):
        values = [t["metrics"][key] for t in trials if t["metrics"].get(key) is not None]
        if values:
            memory[key] = {
                "n": len(values),
                "min": min(values),
                "p50": statistics.median(values),
                "max": max(values),
            }
    return {"stages": table, "metrics": memory}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="built checkout to measure")
    parser.add_argument("--label", required=True, help="revision label for the report")
    parser.add_argument("--trials", type=int, default=5)
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--out", required=True, help="JSON output path")
    parser.add_argument("--keep", action="store_true", help="keep the temp work dir")
    parser.add_argument("--git-rev", default="", help="revision id when the checkout has no .git")
    parser.add_argument(
        "--npm",
        default="npm",
        help="npm executable for pack/install (use a Node 24 wrapper for a fair install)",
    )
    parser.add_argument(
        "--npm-cache-seed",
        default=os.environ.get("DOKANA_NPM_CACHE") or "",
        help=(
            "read-only npm cache seed; its _cacache is copied into a private cache "
            "inside the work dir and npm only ever writes there"
        ),
    )
    parser.add_argument(
        "--gate-packs",
        default="",
        help="directory of the gate's packed tarballs; hashes must match byte for byte",
    )
    parser.add_argument(
        "--gate-fingerprint",
        default="",
        help="gate source fingerprint file, recorded by hash for the frozen-source claim",
    )
    parser.add_argument(
        "--require-clean",
        action="store_true",
        help="refuse to measure a checkout with uncommitted changes (frozen-source guard)",
    )
    parser.add_argument(
        "--install-only",
        action="store_true",
        help="install and report the resolved launcher, then exit without trials",
    )
    parser.add_argument(
        "--baseline-reopen-marker",
        default="handoff_complete",
        choices=["handoff_complete", "dokana_ready"],
        help="reopen anchor the baseline series was measured with",
    )
    args = parser.parse_args()

    repo = Path(args.repo).resolve()
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"dokana-bench-{args.label}-"))
    app = work / "app"
    app.mkdir()
    metadata = {
        "label": args.label,
        "repo": str(repo),
        "git_rev_override": args.git_rev,
        "git": subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        ).stdout.strip(),
        "node": subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip(),
        "npm": subprocess.run(["npm", "--version"], capture_output=True, text=True).stdout.strip(),
        "host": os.uname().nodename,
        "cpus": os.cpu_count(),
        "loadavg_start": os.getloadavg(),
        "interval_ms": 20,
        "work_dir": str(work),
    }
    print(f"[bench] installing {args.label} from {repo}", flush=True)
    cache = None
    if args.npm_cache_seed:
        seed = Path(args.npm_cache_seed).resolve()
        assert (seed / "_cacache").is_dir(), ("cache seed must contain _cacache", str(seed))
        # npm updates cache metadata and logs, so the seed is only ever read: the
        # install runs against a private copy inside this run's work dir.
        cache = work / "npm-cache"
        cache.mkdir()
        subprocess.run(
            ["cp", "-a", "--reflink=auto", str(seed / "_cacache"), str(cache / "_cacache")],
            check=True,
        )
        assert not str(cache).startswith(str(seed)), (cache, seed)
    print(
        f"[bench] npm={args.npm} cache={'private copy of ' + args.npm_cache_seed if cache else 'registry'} "
        f"offline={bool(cache)}",
        flush=True,
    )
    git_status = subprocess.run(
        ["git", "-C", str(repo), "status", "--porcelain"],
        capture_output=True,
        text=True,
        check=False,
    )
    metadata["git_dirty"] = bool(git_status.stdout.strip()) if git_status.returncode == 0 else None
    metadata["git_status_entries"] = (
        len([line for line in git_status.stdout.splitlines() if line.strip()])
        if git_status.returncode == 0
        else None
    )
    if args.require_clean:
        assert git_status.returncode == 0, "not a git checkout; cannot prove the source is frozen"
        assert not git_status.stdout.strip(), (
            "checkout has uncommitted changes; freeze the source before measuring",
            git_status.stdout[:2000],
        )
    mode, executable, extension, tarballs = install(repo, app, args.npm, cache)
    assert executable.is_file(), executable
    metadata["launcher"] = mode
    identity = tarball_identity(tarballs)
    metadata["identity"] = identity
    gate = gate_pack_hashes(args.gate_packs)
    metadata["gate_packs"] = args.gate_packs or None
    metadata["gate_tarballs_match"] = (
        None
        if gate is None
        else gate
        == {entry["name"]: entry["sha256"] for entry in identity["tarballs"]}
    )
    if args.gate_fingerprint:
        fingerprint = Path(args.gate_fingerprint).resolve()
        metadata["gate_fingerprint"] = {
            "path": str(fingerprint),
            "sha256": sha256_file(fingerprint) if fingerprint.is_file() else None,
        }
    print(
        "[bench] identity " + ", ".join(f"{e['name']}={e['sha256'][:16]}" for e in identity["tarballs"]),
        flush=True,
    )
    if gate is not None:
        if not metadata["gate_tarballs_match"]:
            raise AssertionError(("packed tarballs differ from the gate artifacts", gate, identity))
        print("[bench] packed tarballs match the gate artifacts byte for byte", flush=True)
    metadata["npm_used"] = args.npm
    metadata["npm_cache"] = str(cache) if cache else None
    metadata["npm_cache_seed"] = args.npm_cache_seed or None
    metadata["offline_install"] = bool(cache)
    metadata["executable"] = str(executable)
    metadata["baseline_reopen_marker"] = args.baseline_reopen_marker
    metadata["metric_notes"] = {
        "reopen_to_ready": (
            "anchored on the first public startup marker; compared against "
            "--baseline-reopen-marker and flagged in per-trial comparability"
        ),
        "rss_peak_total": "process-wide RSS of the CLI process; includes worker threads",
        "main_heap_peak": "heapUsed of the main isolate only; worker heaps are not sampled",
        "rss_peak_sampled_sum": "sum of live sampled CLI processes; equals the process peak when no children exist",
        "sampled_processes": "CLI processes sampled in this trial (sequential PTY runs)",
    }
    if args.install_only:
        out.write_text(
            json.dumps(
                {
                    "metadata": metadata,
                    "install_only": True,
                    "launcher": mode,
                    "executable": str(executable),
                    "extension": str(extension),
                },
                indent=2,
            )
            + "\n"
        )
        print(f"[bench] install-only ok: launcher={mode} executable={executable}", flush=True)
        print(f"[bench] wrote {out}", flush=True)
        return 0
    trials = []
    server = ModelServer()
    try:
        for index in range(args.warmup + args.trials):
            base = work / f"trial-{index:02d}"
            base.mkdir()
            marks, counts, samples, completion = measured_trial(
                repo, app, extension, base, server.server_port, server, mode, executable
            )
            metrics = summarize(load_samples(samples), marks)
            row = {
                "trial": index,
                "warmup": index < args.warmup,
                "stages": stages(marks),
                "metrics": metrics,
                "model_calls": counts,
                "launcher": mode,
                "completion": completion,
                "comparability": {},

            }
            if completion.get("reopen_marker") != args.baseline_reopen_marker:
                row["comparability"]["reopen_to_ready"] = (
                    f"marker differs: {completion.get('reopen_marker')} here vs "
                    f"{args.baseline_reopen_marker} in the baseline series; "
                    "reopen_to_ready is not directly comparable"
                )
            print(
                f"[bench] trial {index}{' (warmup)' if row['warmup'] else ''} "
                f"ready={row['stages']['launch_to_ready']:.3f}s "
                f"delegate={_fmt(row['stages']['delegate_window'])}s "
                f"resume={_fmt(row['stages']['resume_turn'])}s "
                f"marker={completion['marker']} "
                f"committed={completion['committed']} "
                f"reopen_marker={completion.get('reopen_marker')} "
                f"rss_peak={metrics.get('rss_peak_total', 0) / 1e6:.0f}MB "
                f"elu={metrics.get('elu')}",
                flush=True,
            )
            if not row["warmup"]:
                trials.append(row)
    finally:
        server.close()
    metadata["loadavg_end"] = os.getloadavg()
    document = {
        "metadata": metadata,
        "trials": trials,
        "aggregate": aggregate(trials),
    }
    out.write_text(json.dumps(document, indent=2) + "\n")
    print(f"[bench] wrote {out}", flush=True)
    if not args.keep:
        print(f"[bench] kept work dir {work} (delete manually to reclaim space)", flush=True)


if __name__ == "__main__":
    sys.exit(main())
