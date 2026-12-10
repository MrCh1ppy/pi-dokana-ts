"""Install the two packed workspaces and drive the installed interactive Pi CLI."""

import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import select
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time


ROOT = Path(__file__).resolve().parents[1]
DIRECT = os.environ.get("DOKANA_TEST_DIRECT_ALFRED") == "1"
ENTRY = "alfred" if DIRECT else "jester"
CHILD = "explorer" if DIRECT else "alfred"
REPORT = "EXPLORER-EVIDENCE" if DIRECT else "ALFRED-EVIDENCE"


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == "fixture"
        messages = body["messages"]
        prompt = str(messages[0]["content"])
        last = str(messages[-1]["content"])
        names = sorted(t["function"]["name"] for t in body.get("tools", []))
        name, args, text = None, {}, None
        if ("You are Alfred" if DIRECT else "You are Jester") in prompt:
            assert names == ["send_message", "spawn_agent", "stop_agent"], names
            if "resume verification" in last:
                assert any("HANDOFF-COMPLETE" in str(m["content"]) for m in messages[:-1])
                text = "RESUME-VERIFIED"
            elif REPORT in last:
                text = "HANDOFF-COMPLETE"
            elif "test forbidden profile" in last:
                name, args = (
                    "spawn_agent",
                    {
                        "profile": "deep-worker" if DIRECT else "explorer",
                        "message": "Must not start",
                    },
                )
            elif "Tool not authorized" in last:
                text = "GRANT-DENIED"
            elif "Forbidden child profile" in last:
                text = "PROFILE-DENIED"
            elif messages[-1]["role"] == "tool" or "Agent report from" in last:
                text = f"Waiting for {CHILD}."
            else:
                name, args = (
                    "spawn_agent",
                    {"profile": CHILD, "message": "Investigate evidence.txt read-only."},
                )
        elif "You are Alfred" in prompt:
            assert names == ["send_message", "spawn_agent", "stop_agent"], names
            if "EXPLORER-EVIDENCE" in last:
                text = "ALFRED-EVIDENCE"
            elif messages[-1]["role"] == "tool":
                text = "Waiting for Explorer."
            else:
                name, args = (
                    "spawn_agent",
                    {"profile": "explorer", "message": "Read evidence.txt, do not modify it."},
                )
        else:
            assert "You are the Explorer" in prompt and names == [
                "find",
                "grep",
                "ls",
                "read",
                "send_message",
            ], (prompt, names)
            if messages[-1]["role"] == "tool":
                assert "loopback fixture" in last
                text = "EXPLORER-EVIDENCE"
            else:
                name, args = "read", {"path": "evidence.txt"}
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


class Terminal:
    def __init__(self, cmd, cwd, env, server):
        self.server = server
        self.fd, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 160, 0, 0))
        self.process = subprocess.Popen(
            cmd, cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True
        )
        os.close(slave)
        self.output = b""

    def readable(self, fds, timeout):
        ready = select.select([*fds, self.server.errors], [], [], timeout)[0]
        if self.server.errors in ready:
            raise self.server.error
        return ready

    def expect(self, token):
        end = time.monotonic() + 25
        while token.encode() not in self.output:
            timeout = end - time.monotonic()
            if timeout <= 0 or not self.readable([self.fd], timeout):
                raise AssertionError((token, self.output[-5000:]))
            self.output += os.read(self.fd, 65536)
        self.output = self.output.split(token.encode(), 1)[1]

    def enter(self, text):
        os.write(self.fd, text.encode() + b"\r")

    def bound(self, pipe):
        end = time.monotonic() + 15
        while time.monotonic() < end:
            readable = self.readable([pipe, self.fd], max(0, end - time.monotonic()))
            if pipe in readable:
                return json.loads(os.read(pipe, 4096))["data"]
            if self.fd in readable:
                self.output += os.read(self.fd, 65536)
        raise AssertionError(("Missing native navigation event", self.output[-4000:]))

    def close(self):
        try:
            if sys.exc_info()[1] is not None:
                # Do not mask the original failure with a second /quit timeout.
                return
            self.enter("/quit")
            end = time.monotonic() + 10
            while self.process.poll() is None and time.monotonic() < end:
                if select.select([self.fd], [], [], max(0, end - time.monotonic()))[0]:
                    try:
                        self.output += os.read(self.fd, 65536)
                    except OSError:
                        break
            assert self.process.wait(timeout=10) == 0
        finally:
            self.process.kill()
            self.process.wait()
            os.close(self.fd)


class ModelServer(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        self.error = sys.exc_info()[1]
        os.write(self.signal, b"!")


def main(base):
    app, cwd, agent, home = (base / name for name in ("app", "workspace", "agent", "home"))
    for directory in (app, cwd, agent, home):
        directory.mkdir()
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "PI_OFFLINE": "1",
        "PI_CODING_AGENT_DIR": str(agent),
        "PI_DOKANA_AGENT_DIR": str(agent),
        "PI_DOKANA_STATE_DIR": str(base / "state"),
    }
    print("Pack production workspaces and install both artifacts with stock Pi", flush=True)
    for workspace in ("engine", "extension"):
        subprocess.run(
            [
                "npm",
                "pack",
                "--silent",
                "--workspace",
                "@dokana/" + workspace,
                "--pack-destination",
                str(app),
            ],
            env=env,
            cwd=ROOT,
            check=True,
        )
    (app / "package.json").write_text('{"private":true,"type":"module"}')
    cache = os.environ.get("DOKANA_NPM_CACHE")
    npm = [
        "npm",
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--registry=https://registry.npmjs.org",
    ]
    if cache:
        npm += ["--cache", cache, "--offline"]
    subprocess.run(
        npm + ["@earendil-works/pi-coding-agent@1.9.0", *map(str, app.glob("*.tgz"))],
        env=env,
        cwd=app,
        check=True,
    )
    subprocess.run(["npm", "ls", "@earendil-works/pi-coding-agent"], env=env, cwd=app, check=True)
    extension = app / "node_modules/@dokana/extension"
    bundled = extension / "dist/agents"
    assert (bundled / "catalog.json").is_file() and not extension.is_symlink()
    server = ModelServer(("127.0.0.1", 0), Model)
    server.errors, server.signal = os.pipe()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    (agent / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "local": {
                        "api": "openai-completions",
                        "apiKey": "fixture",
                        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                        "models": [{"id": "fixture"}],
                    }
                }
            }
        )
    )
    (cwd / "evidence.txt").write_text("loopback fixture")
    probe = app / "test-probe.js"
    shutil.copy(ROOT / "packages/extension/.test-dist/tui-probe.js", probe)
    fifo = base / "bindings"
    os.mkfifo(fifo)
    pipe = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
    env.update(DOKANA_TEST_ROOT=str(base / "root.jsonl"), DOKANA_TEST_EVENTS=str(fifo))
    # Keep the installed prompts, root selection and permissions; use only the loopback model.
    assets = base / "fixture-assets"
    shutil.copytree(bundled, assets)
    catalog = assets / "catalog.json"
    config = json.loads(catalog.read_text())
    for role in config["profiles"].values():
        role["model"] = {"provider": "local", "id": "fixture"}
        role["thinking"] = "off"
    catalog.write_text(json.dumps(config))
    env["PI_DOKANA_ASSETS"] = str(assets)
    if DIRECT:
        env["PI_DOKANA_CONFIG"] = str(bundled / "direct-alfred.json")
    settings = {
        "packages": [str(extension)],
        "defaultProvider": "local",
        "defaultModel": "fixture",
        "defaultThinkingLevel": "off",
        "quietStartup": True,
        "defaultProjectTrust": "always",
    }
    cmd = [
        str(app / "node_modules/.bin/pi"),
        "--offline",
        "-e",
        str(probe),
        "--session",
        str(base / "root.jsonl"),
    ]
    for phase in ("default", "delegate", "resume"):
        if phase != "default":
            settings["steeringMode"] = "all"
        (agent / "settings.json").write_text(json.dumps(settings))
        print("Starting PTY phase:", phase, flush=True)
        term = Terminal(cmd, cwd, env, server)
        try:
            if phase == "default":
                term.expect("Set steeringMode: all")
            else:
                initial = term.bound(pipe)
                assert initial["profile"] == ENTRY and initial["branch"] is None
                term.expect("Dokana ready" if phase == "delegate" else "HANDOFF-COMPLETE")
                if phase == "delegate":
                    original = initial["root"]
                    contender = Terminal(cmd, cwd, env, server)
                    try:
                        contender.expect("database is locked")
                    finally:
                        contender.close()
                    term.enter("test no delegation grant")
                    term.expect("GRANT-DENIED")
                    term.enter("/dokana allow")
                    term.expect("Delegation enabled")
                    term.enter("test forbidden profile")
                    term.expect("PROFILE-DENIED")
                    term.enter(
                        "Authorized read-only investigation of evidence.txt via Alfred and Explorer"
                    )
                    term.expect(REPORT)
                    term.expect("HANDOFF-COMPLETE")
                else:
                    assert initial["root"] == original
                    term.enter("resume verification")
                    term.expect("RESUME-VERIFIED")
                    for nav in ("reload", "fork", "new", "switch", "tree", "reload"):
                        term.enter("/fixture-nav " + nav)
                        binding = term.bound(pipe)
                        assert binding["profile"] == ENTRY
                        if nav in ("fork", "new"):
                            assert binding["root"] != original
                        else:
                            assert binding["root"] == original
                        if nav == "tree":
                            assert binding["branch"] is not None
                            branch = binding["branch"]
                        elif nav == "reload" and "branch" in locals():
                            assert binding["branch"] == branch
                        print("Native", nav, "binding", binding, flush=True)
            print("PTY", phase, "passed; pid", term.process.pid, flush=True)
        finally:
            term.close()
    entries = [json.loads(line) for line in (base / "root.jsonl").read_text().splitlines()]
    replies = [
        e
        for e in entries
        if e["type"] == "custom_message"
        and e["customType"] == "dokana"
        and e["details"]["text"] == REPORT
    ]
    assert len(replies) == 1 and replies[0]["display"]
    for path in (base / "state").glob("*.sqlite"):
        with sqlite3.connect(path) as db:
            scope = db.execute("select root,branch from scope").fetchone()
            sessions = db.execute(
                "select profile,history from sessions where parent is not null"
            ).fetchall()
            if scope == (original, None):
                assert sorted(p for p, _ in sessions) == (
                    ["explorer"] if DIRECT else ["alfred", "explorer"]
                )
                assert db.execute(
                    "select count(*) from messages where state!='done'"
                ).fetchone() == (0,)
                for _, history in sessions:
                    child = [json.loads(line) for line in Path(history).read_text().splitlines()]
                    assert not any(e.get("message", {}).get("role") == "user" for e in child)
            else:
                assert not sessions
    print(
        f"Root JSONL: one displayed {CHILD} conclusion; resumed same file. No provider credentials used."
    )
    server.shutdown()
    os.close(server.errors)
    os.close(server.signal)
    os.close(pipe)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dokana-pty-") as temp:
        main(Path(temp))
