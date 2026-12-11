"""Drive the installed pi-dokana CLI with real PTY input and a loopback model."""

import argparse
from collections import Counter
from contextlib import closing
import errno
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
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
FORBIDDEN = "test forbidden profile"
DELEGATE = "Authorized read-only investigation of evidence.txt via Alfred and Explorer"
RESUME = "resume verification"
JESTER_TOOLS = ["send_message", "spawn_agent", "stop_agent"]
ALFRED_TOOLS = ["bash", "find", "ls", *JESTER_TOOLS]
ANSI = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
BRACKETED_PASTE_ON = b"\x1b[?2004h"
BRACKETED_PASTE_OFF = b"\x1b[?2004l"
PI = "@earendil-works/pi-coding-agent"
UPSTREAM = f"https://registry.npmjs.org/{PI}/-/pi-coding-agent-1.9.0.tgz"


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
            self.server.record(ENTRY)
            assert names == (ALFRED_TOOLS if DIRECT else JESTER_TOOLS), names
            if RESUME in last:
                assert messages[-1]["role"] == "user"
                self.server.record("resume")
                assert any("HANDOFF-COMPLETE" in str(m["content"]) for m in messages[:-1])
                text = "RESUME-VERIFIED"
            elif REPORT in last:
                self.server.record("parent-result")
                text = "HANDOFF-COMPLETE"
            elif FORBIDDEN in last:
                assert messages[-1]["role"] == "user"
                name, args = (
                    "spawn_agent",
                    {
                        "profile": "deep-worker" if DIRECT else "explorer",
                        "message": "Must not start",
                    },
                )
            elif "Forbidden child profile" in last:
                assert messages[-1]["role"] == "tool"
                self.server.record("denied")
                text = "PROFILE-DENIED"
            elif messages[-1]["role"] == "tool" or "from @" in last:
                text = f"Waiting for {CHILD}."
            else:
                assert messages[-1]["role"] == "user" and DELEGATE in last, last
                name, args = (
                    "spawn_agent",
                    {"profile": CHILD, "message": "Investigate evidence.txt read-only."},
                )
        elif "You are Alfred" in prompt:
            self.server.record("alfred")
            assert names == ALFRED_TOOLS, names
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
                self.server.record("read-evidence")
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
    def __init__(self, cmd, cwd, env, server, exit_status=0):
        self.server = server
        self.exit_status = exit_status
        self.fd, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 160, 0, 0))
            self.process = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
            )
        except BaseException:
            os.close(self.fd)
            raise
        finally:
            os.close(slave)
        self.output = b""
        self.raw_output = b""
        self.waited = False

    def readable(self, fds, timeout):
        ready = select.select([*fds, self.server.errors], [], [], timeout)[0]
        if self.server.errors in ready:
            raise self.server.error
        return ready

    def read(self):
        try:
            output = os.read(self.fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:  # Linux PTY reports EOF as EIO.
                raise
            return False
        self.output += output
        self.raw_output += output
        return bool(output)

    def expect(self, token):
        end = time.monotonic() + 25
        while True:
            text = ANSI.sub(b"", self.output)
            if token.encode() in text:
                previous, self.output = text.split(token.encode(), 1)
                return previous.decode(errors="replace")
            timeout = end - time.monotonic()
            if timeout <= 0 or not self.readable([self.fd], timeout) or not self.read():
                raise AssertionError((token, self.process.poll(), text[-5000:]))

    def enter(self, text):
        os.write(self.fd, text.encode() + b"\r")

    def paste(self, text):
        os.write(self.fd, b"\x1b[200~" + text.encode() + b"\x1b[201~\r")

    def wait(self):
        end = time.monotonic() + 10
        while True:
            timeout = end - time.monotonic()
            if timeout <= 0:
                raise AssertionError(("PTY did not exit", self.output[-5000:]))
            if self.readable([self.fd], timeout) and not self.read():
                break
        code = self.process.wait(timeout=max(0, end - time.monotonic()))
        assert code == self.exit_status, (code, self.exit_status, self.output[-5000:])
        self.waited = True

    def __enter__(self):
        return self

    def __exit__(self, exc_type, *_):
        try:
            if exc_type is None and not self.waited:
                assert self.process.poll() is None, ("Unexpected PTY exit", self.output[-5000:])
                self.enter("/quit")
                self.wait()
        finally:
            self.process.kill()
            self.process.wait()
            os.close(self.fd)


class ModelServer(http.server.ThreadingHTTPServer):
    daemon_threads = False

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Model)
        self.errors, self.signal = os.pipe()
        self.counts = Counter()
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()

    def record(self, key):
        with self.lock:
            self.counts[key] += 1

    def handle_error(self, request, client_address):
        self.error = sys.exc_info()[1]
        os.write(self.signal, b"!")

    def __exit__(self, *_):
        self.shutdown()
        self.thread.join()
        self.server_close()
        os.close(self.errors)
        os.close(self.signal)


def install(app, env, check_only):
    # Build artifacts must already exist. Only npm's temporary install/cache are writable.
    cache = app.parent / "npm-cache"
    seed = os.environ.get("DOKANA_NPM_CACHE")
    if seed:
        shutil.copytree(Path(seed) / "_cacache", cache / "_cacache")
    env["NPM_CONFIG_CACHE"] = str(cache)
    print("Pack and install the patched Pi and production workspaces in isolation", flush=True)
    upstream = str(app.parent / "official-pi.tgz")
    local_upstream = os.environ.get("DOKANA_PI_UPSTREAM")
    if local_upstream:
        shutil.copyfile(local_upstream, upstream)
    else:
        subprocess.run(
            [
                "curl",
                "-qfsSL",
                "--retry",
                "2",
                "--retry-all-errors",
                "--proto",
                "=https",
                "-o",
                upstream,
                UPSTREAM,
            ],
            check=True,
        )
    for workspace in ("engine", "extension"):
        subprocess.run(
            [
                "npm",
                "pack",
                "--ignore-scripts",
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
    workspaces = sorted(map(str, app.glob("*.tgz")))
    assert len(workspaces) == 2, workspaces
    hosted = subprocess.check_output(
        [
            "node",
            str(ROOT / "scripts/hosted-pi.mts"),
            "--upstream",
            upstream,
            "pack",
            str(app.parent / "hosted"),
        ],
        cwd=app,
        env=env,
        text=True,
    ).strip()
    npm = [
        "npm",
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--registry=https://registry.npmjs.org",
    ]
    if seed:
        npm.append("--offline")
    subprocess.run(npm + [*workspaces, hosted], env=env, cwd=app, check=True)
    # Resolve Pi relative to both installed entry points, not from the app or checkout.
    probe = """
        import assert from 'node:assert/strict';
        import { realpathSync } from 'node:fs';
        import { fileURLToPath } from 'node:url';
        const name = '@earendil-works/pi-coding-agent';
        const pi = new URL(`./node_modules/${name}/dist/index.js`, import.meta.url).href;
        for (const peer of ['@dokana/engine/host', '@dokana/extension']) {
          const entry = import.meta.resolve(peer);
          assert.equal(realpathSync(fileURLToPath(entry)), fileURLToPath(entry));
          assert.equal(import.meta.resolve(name, entry), pi, peer);
        }
        assert.equal(realpathSync(fileURLToPath(pi)), fileURLToPath(pi));
        const sdk = await import(pi);
        assert.equal(sdk.HOSTED_INTERACTIVE_API_VERSION, 1);
        assert.equal(typeof sdk.InteractiveMode.prototype.setHostedReady, 'function');
    """
    subprocess.run(
        ["node", "--experimental-import-meta-resolve", "--input-type=module", "--eval", probe],
        env=env,
        cwd=app,
        check=True,
    )
    print("Both installed packages resolve the same local Pi with hosted API v1.", flush=True)
    extension = app / "node_modules/@dokana/extension"
    engine = app / "node_modules/@dokana/engine"
    executable = app / "node_modules/.bin/pi-dokana"
    assert not extension.is_symlink() and not engine.is_symlink()
    assert executable.resolve(strict=True).is_relative_to(extension)
    stock = app.parent / "stock"
    if not check_only:
        stock.mkdir()
        shutil.copyfile(app / "package.json", stock / "package.json")
        subprocess.run(npm + [*workspaces, upstream], env=env, cwd=stock, check=True)
    return executable, extension / "dist/agents", stock / "node_modules/.bin/pi-dokana"


def read_jsonl(file):
    return [json.loads(line) for line in file.read_text().splitlines()]


def user_inputs(entries):
    for entry in entries:
        message = entry.get("message", {})
        if message.get("role") == "user":
            content = message["content"]
            yield (
                content
                if isinstance(content, str)
                else "".join(block["text"] for block in content if block["type"] == "text")
            )


def root_result(entries):
    replies = [
        e
        for e in entries
        if e["type"] == "custom_message"
        and e["customType"] == "dokana"
        and e["details"]["text"] == REPORT
    ]
    assert len(replies) == 1 and replies[0]["display"], replies
    return replies[0]["details"]


def assert_persistence(session, state, cwd):
    entries = read_jsonl(session)
    assert entries[0]["type"] == "session", entries[0]
    root = entries[0]["id"]
    assert list(user_inputs(entries)) == [FORBIDDEN, DELEGATE, RESUME]
    result = root_result(entries)
    assert result["to"] == root, result
    paths = list(state.rglob("*.sqlite"))
    assert len(paths) == 1, paths
    uri = paths[0].as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        assert db.execute("select workspace,root,file,branch from scope").fetchall() == [
            (str(cwd), root, str(session), None)
        ]
        actors = db.execute(
            "select id,parent,profile,history from sessions where parent is not null"
        ).fetchall()
        assert sorted(actor[2] for actor in actors) == (
            ["explorer"] if DIRECT else ["alfred", "explorer"]
        ), actors
        by_role = {profile: (actor, parent, history) for actor, parent, profile, history in actors}
        assert by_role[CHILD][:2] == (result["from"], root), by_role
        if not DIRECT:
            assert by_role["explorer"][1] == by_role["alfred"][0], by_role
        assert db.execute("select count(*) from messages where state!='done'").fetchone() == (0,)
        assert db.execute(
            'select "from","to",text,kind,state from messages where id=?', (result["id"],)
        ).fetchone() == (result["from"], root, REPORT, "result", "done")
        for _, _, history in by_role.values():
            child = read_jsonl(Path(history))
            assert not list(user_inputs(child)), history
    print(f"Same root JSONL: one displayed {CHILD} result, committed alongside its child history.")


def await_persistence(session, predicate):
    end = time.monotonic() + 25
    while time.monotonic() < end:
        if session.exists():
            try:
                entries = read_jsonl(session)
            except json.JSONDecodeError:  # A write may be in progress.
                pass
            else:
                if predicate(entries):
                    return entries
        time.sleep(0.05)
    raise AssertionError(f"Expected history was not persisted to {session}")


def assert_stock_fails(stock, cwd, env, server, session):
    audit = session.parent / "audit-raw-mode.mjs"
    audit.write_text(
        """
        import { ReadStream } from 'node:tty';
        const setRawMode = ReadStream.prototype.setRawMode;
        ReadStream.prototype.setRawMode = function (raw) {
          if (raw) process.stderr.write('[unexpected raw mode]\\n');
          return setRawMode.call(this, raw);
        };
        """
    )
    negative_env = {**env, "NODE_OPTIONS": f"--import={audit.as_uri()}"}
    with Terminal([str(stock), "--session", str(session)], cwd, negative_env, server, 1) as term:
        term.wait()
        output = term.raw_output
        assert re.search(
            rb"(?:hosted[^\r\n]*(?:pi|api)|(?:patch(?:ed)?|pi)[^\r\n]*hosted)", output, re.I
        ), output
        assert b"\x1b" not in output and b"[unexpected raw mode]" not in output, output
    assert not session.exists() and not server.counts, (session.exists(), server.counts)


def exercise(cmd, cwd, env, server, session):
    print(f"Start installed native PTY ({ENTRY})", flush=True)
    with Terminal(cmd, cwd, env, server) as term:
        term.expect(f"Dokana ready: {ENTRY}")
        assert BRACKETED_PASTE_ON in term.raw_output, "CLI did not start the native terminal"
        initial_bytes = session.read_bytes()
        with Terminal(cmd, cwd, env, server, exit_status=1) as contender:
            contender.expect("database is locked")
            contender.wait()
        assert session.read_bytes() == initial_bytes, "The contender altered root history"
        term.paste(FORBIDDEN)
        term.expect("PROFILE-DENIED")
        term.paste(DELEGATE)
        term.expect("HANDOFF-COMPLETE")
        initial = await_persistence(
            session,
            lambda entries: any(
                e.get("customType") == "dokana" and (e.get("details") or {}).get("text") == REPORT
                for e in entries
            ),
        )
        original = initial[0]["id"]
        report = root_result(initial)
    assert BRACKETED_PASTE_OFF in term.raw_output, "CLI did not restore the terminal"

    print("Resume the same installed CLI session", flush=True)
    with Terminal(cmd, cwd, env, server) as term:
        term.expect(f"Dokana ready: {ENTRY}")
        assert BRACKETED_PASTE_ON in term.raw_output, "CLI did not start the native terminal"
        term.paste(RESUME)
        term.expect("RESUME-VERIFIED")
        await_persistence(session, lambda entries: RESUME in user_inputs(entries))
    assert BRACKETED_PASTE_OFF in term.raw_output, "CLI did not restore the terminal"
    assert read_jsonl(session)[0]["id"] == original
    assert root_result(read_jsonl(session))["id"] == report["id"]


def main(base, check_only):
    app, cwd, agent, home, state = (
        base / name for name in ("app", "workspace", "agent", "home", "state")
    )
    for directory in (app, cwd, agent, home):
        directory.mkdir()
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "NPM_CONFIG_USERCONFIG": str(base / "user.npmrc"),
        "NPM_CONFIG_GLOBALCONFIG": str(base / "global.npmrc"),
        "PI_OFFLINE": "1",
        "PI_CODING_AGENT_DIR": str(agent),
        "PI_DOKANA_STATE_DIR": str(state),
    }
    executable, bundled, stock = install(app, env, check_only)
    if check_only:
        return
    help_text = subprocess.run(
        [str(executable), "--help"], cwd=cwd, env=env, check=True, capture_output=True, text=True
    ).stdout
    assert "Usage: pi-dokana [--session FILE" in help_text, help_text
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
        env["PI_DOKANA_CONFIG"] = str(assets / "direct-alfred.json")
    (agent / "settings.json").write_text(
        json.dumps(
            {
                "defaultProvider": "local",
                "defaultModel": "fixture",
                "defaultThinkingLevel": "off",
            }
        )
    )
    (cwd / "evidence.txt").write_text("loopback fixture")
    session = base / "root.jsonl"
    cmd = [str(executable), "--session", str(session)]
    with ModelServer() as server:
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
        assert_stock_fails(stock, cwd, env, server, session)
        exercise(cmd, cwd, env, server, session)
        for key in ("denied", "read-evidence", "parent-result", "resume"):
            assert server.counts[key] == 1, server.counts
    assert_persistence(session, state, cwd)
    assert (cwd / "evidence.txt").read_text() == "loopback fixture"
    print("Installed PTY passed using only the loopback model.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--install-only", action="store_true", help="verify tarballs and shared Pi; do not run PTY"
    )
    with tempfile.TemporaryDirectory(prefix="dokana-pty-") as temp:
        main(Path(temp).resolve(), parser.parse_args().install_only)
