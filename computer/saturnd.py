#!/usr/bin/env python3
"""saturnd: the Saturn computer daemon. A dumb executor, Linux only, stdlib only.

computer/setup.sh installs it to /opt/saturnd/saturnd.py and runs it as the
unprivileged system user `saturn` from a system unit, listening on 127.0.0.1
behind `tailscale serve` HTTPS. The Saturn server is the only client; it holds
the model loop, decides which session names are allowed, and clamps limits
before they get here. This file enforces only what must hold even against a
caller that holds the token:

- Every request needs `Authorization: Bearer <token>` (constant-time compare);
  anything else is 401 with an empty body. Bodies over 1 MB are refused.
- Nothing is logged: not the token, not a request body, not a path.
- No subprocess goes through a shell, except run_command, whose string is the
  caller's own and goes to bash as one argv element. `type` text rides stdin
  (argv shows in `ps`); `key` names are checked against a pattern, so no second
  xdotool command rides along; `open_url` takes http(s) only, so a "url" can't
  be a Chromium switch.

A session is one Xvfb display + openbox + Chromium with its own profile under
~/sessions/<name>, started on first use and kept running. `--selfcheck` asserts
the pure parts (argv builders, checks, clamps) and runs on any OS.

HTTP (errors are {"error": "..."} with a 4xx/5xx status):
  GET  /status                 {"ok", "version", "sessions": [{"name", "running"}]}
  GET  /screen?session=<name>  image/jpeg, 1280x800
  POST /act {"session", "action", "args"}  {"ok": true, "output": "..."}
  POST /reset {}               wipe every profile, stop every display
  POST /disable {}             reset, delete the token, exit; the unit's
                               ConditionPathExists keeps it from coming back
"""

import hmac
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

VERSION = 1
WIDTH, HEIGHT = 1280, 800
MAX_BODY = 1 << 20
MAX_TIMEOUT_S, MAX_OUTPUT_KB = 600, 256
SESSION_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,23}$")
KEY_RE = re.compile(r"^[A-Za-z0-9_]{1,32}$")
KEY_ALIASES = {
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "cmd": "super", "win": "super", "super": "super", "meta": "super",
    "ctrl": "ctrl", "control": "ctrl", "pageup": "Prior", "pagedown": "Next",
    "backspace": "BackSpace", "del": "Delete", "delete": "Delete",
}
SCROLL_BUTTONS = {"up": "4", "down": "5", "left": "6", "right": "7"}
HOME = os.path.expanduser("~")
PROFILES = os.path.join(HOME, "sessions")  # not hidden: snap Chromium can't open dotdirs


class Bad(Exception):
    """A caller error; its message goes back as a 400."""


# --- pure parts (asserted by --selfcheck) -------------------------------------


def check_bearer(header, token):
    if not token or not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[7:].encode(), token.encode())


def check_session(name):
    if not isinstance(name, str) or not SESSION_RE.match(name):
        raise Bad("bad session name")
    return name


def num(args, k, lo, hi):
    v = args.get(k)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise Bad(f"{k} must be a number")
    return max(lo, min(hi, int(v)))


def keys(s):
    """One combo like ctrl+l or Return. Keysyms only: no spaces, no options."""
    if not isinstance(s, str) or not s or len(s) > 100:
        raise Bad("keys is required")
    parts = s.split("+")
    if len(parts) > 5 or not all(KEY_RE.match(p) for p in parts):
        raise Bad(f'bad key "{s}": use one combo of keysyms, like ctrl+l or Return')
    return "+".join(KEY_ALIASES.get(p.lower(), p) for p in parts)


def check_url(u):
    if not isinstance(u, str) or len(u) > 8192 or any(c.isspace() or ord(c) < 32 for c in u):
        raise Bad("url must be http(s)")
    p = urlsplit(u)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise Bad("url must be http(s)")
    return u


def xdo(action, args):
    """One screen action -> (xdotool argv, stdin text or None)."""
    xy = lambda kx, ky: [str(num(args, kx, 0, WIDTH - 1)), str(num(args, ky, 0, HEIGHT - 1))]
    if action in ("left_click", "right_click", "double_click"):
        button, repeat = {"right_click": ("3", "1"), "double_click": ("1", "2")}.get(action, ("1", "1"))
        return ["xdotool", "mousemove", "--sync", *xy("x", "y"), "click", "--repeat", repeat, button], None
    if action == "left_click_drag":
        return ["xdotool", "mousemove", "--sync", *xy("x1", "y1"), "mousedown", "1",
                "mousemove", "--sync", *xy("x2", "y2"), "mouseup", "1"], None
    if action == "scroll":
        button = SCROLL_BUTTONS.get(args.get("direction"))
        if not button:
            raise Bad("direction must be up, down, left or right")
        amount = num(args, "amount", 1, 20) if "amount" in args else 3
        return ["xdotool", "mousemove", "--sync", *xy("x", "y"), "click", "--repeat", str(amount), button], None
    if action == "type":
        text = args.get("text")
        if not isinstance(text, str) or not text:
            raise Bad("text is required")
        return ["xdotool", "type", "--delay", "12", "--file", "-"], text
    if action == "key":
        return ["xdotool", "key", "--", keys(args.get("keys"))], None
    raise Bad(f'unsupported action "{action}"')


def clamp_command(args):
    cmd = args.get("command")
    if not isinstance(cmd, str) or not cmd.strip():
        raise Bad("command is required")
    t = num(args, "timeoutSeconds", 1, MAX_TIMEOUT_S) if "timeoutSeconds" in args else 60
    kb = num(args, "outputKb", 1, MAX_OUTPUT_KB) if "outputKb" in args else 16
    return cmd, t, kb


def finish_output(data, cap, code, timeout_s):
    out = data[:cap].decode("utf-8", "replace")
    if len(data) > cap:
        out += "\n[output truncated]"
    tail = f"[timed out after {timeout_s} s]" if code is None else f"[exit code {code}]"
    return (out + ("\n" if out and not out.endswith("\n") else "") + tail)


# --- sessions -----------------------------------------------------------------

lock = threading.Lock()  # ponytail: one lock for every session start/stop, per-session locks if starts collide
sessions = {}  # name -> {"display": ":11", "procs": [Popen]}


def chromium():
    return shutil.which("chromium") or shutil.which("chromium-browser") or "chromium"


def browser_argv(name, url=None):
    return [chromium(), f"--user-data-dir={os.path.join(PROFILES, name)}", "--no-first-run",
            "--password-store=basic", "--noerrdialogs", "--hide-crash-restore-bubble",
            "--start-maximized", f"--window-size={WIDTH},{HEIGHT}",
            "--disable-features=WebRtcPipeWireCamera", "--", url or "about:blank"]


def spawn(argv, display, stdin=subprocess.DEVNULL):
    env = dict(os.environ, DISPLAY=display)
    return subprocess.Popen(argv, env=env, stdin=stdin, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=True)


def alive(p):
    return p is not None and p.poll() is None


def ensure(name):
    """The session's display, started (or restarted) if it is not up."""
    with lock:
        s = sessions.get(name)
        if s and alive(s["procs"][0]):
            if not alive(s["procs"][2]):  # the browser was closed: bring one back
                s["procs"][2] = spawn(browser_argv(name), s["display"])
            return s["display"]
        if s:
            stop(name)
        used = {v["display"] for v in sessions.values()}
        n = next(n for n in range(11, 200)
                 if f":{n}" not in used and not os.path.exists(f"/tmp/.X11-unix/X{n}"))
        display = f":{n}"
        xvfb = subprocess.Popen(["Xvfb", display, "-screen", "0", f"{WIDTH}x{HEIGHT}x24", "-nolisten", "tcp"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(50):
            if os.path.exists(f"/tmp/.X11-unix/X{n}"):
                break
            time.sleep(0.1)
        else:
            xvfb.kill()
            raise RuntimeError(f"the display for {name} did not come up")
        os.makedirs(PROFILES, mode=0o700, exist_ok=True)
        sessions[name] = {"display": display,
                          "procs": [xvfb, spawn(["openbox"], display), spawn(browser_argv(name), display)]}
        time.sleep(2)
        return display


def stop(name):
    """Kill a session's processes. Caller holds `lock`."""
    s = sessions.pop(name, None)
    for p in reversed(s["procs"] if s else []):
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()


def wipe():
    with lock:
        for name in list(sessions):
            stop(name)
        shutil.rmtree(PROFILES, ignore_errors=True)


def run(argv, display, text=None):
    r = subprocess.run(argv, env=dict(os.environ, DISPLAY=display), capture_output=True,
                       input=text.encode() if text is not None else None,
                       stdin=None if text is not None else subprocess.DEVNULL, timeout=60)
    if r.returncode != 0:
        raise RuntimeError(f"{argv[0]} failed: {r.stderr.decode('utf-8', 'replace').strip()[:300]}")
    return r.stdout


def screen(name):
    d = ensure(name)
    out = run(["import", "-display", d, "-window", "root", "-quality", "60", "jpg:-"], d)
    if not out:
        raise RuntimeError("screenshot failed")
    return out


def run_command(cmd, timeout_s, kb):
    cap = kb * 1024
    p = subprocess.Popen(["/bin/bash", "-lc", cmd], cwd=HOME, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    buf = bytearray()

    def drain():  # keep the first `cap` bytes, read and drop the rest so the child never blocks
        for chunk in iter(lambda: p.stdout.read1(65536), b""):
            if len(buf) <= cap:
                buf.extend(chunk[: cap + 1 - len(buf)])

    t = threading.Thread(target=drain, daemon=True)
    t.start()
    try:
        code = p.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        code = None
    try:
        os.killpg(p.pid, signal.SIGKILL)  # the whole group: background children too
    except OSError:
        pass
    p.wait()
    t.join(5)
    return finish_output(bytes(buf), cap, code, timeout_s)


def act(body):
    name = check_session(body.get("session"))
    action, args = body.get("action"), body.get("args") or {}
    if not isinstance(args, dict):
        raise Bad("args must be an object")
    if action == "run_command":
        return run_command(*clamp_command(args))
    if action == "wait":
        time.sleep(num(args, "seconds", 0, 10))
        return ""
    if action == "drop_session":
        with lock:
            stop(name)
            shutil.rmtree(os.path.join(PROFILES, name), ignore_errors=True)
        return ""
    if action == "open_url":
        url = check_url(args.get("url"))
        p = spawn(browser_argv(name, url), ensure(name))
        try:  # hands the url to the running browser and exits; if none, it becomes the browser
            p.wait(5)
        except subprocess.TimeoutExpired:
            with lock:
                if name in sessions:
                    sessions[name]["procs"][2] = p
        time.sleep(2)
        return "opened"
    argv, text = xdo(action, args)
    run(argv, ensure(name), text)
    return ""


def status():
    on_disk = set(os.listdir(PROFILES)) if os.path.isdir(PROFILES) else set()
    with lock:
        running = {n for n, s in sessions.items() if alive(s["procs"][0])}
    names = sorted(n for n in on_disk | running if SESSION_RE.match(n))
    return {"ok": True, "version": VERSION, "sessions": [{"name": n, "running": n in running} for n in names]}


# --- HTTP ---------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    token = ""
    token_file = ""

    def log_message(self, *a):  # never log: paths carry session names, bodies carry text
        pass

    def send(self, code, data=b"", ctype="application/json"):
        self.send_response(code)
        if data:
            self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def json(self, code, obj):
        self.send(code, json.dumps(obj).encode())

    def handle_one(self, fn):
        if not check_bearer(self.headers.get("Authorization"), self.token):
            return self.send(401)
        try:
            fn()
        except Bad as e:
            self.json(400, {"error": str(e)})
        except Exception as e:  # noqa: BLE001 - every failure answers, none kills the thread
            self.json(500, {"error": str(e)[:500] or type(e).__name__})

    def do_GET(self):
        def go():
            u = urlsplit(self.path)
            if u.path == "/status":
                return self.json(200, status())
            if u.path == "/screen":
                name = check_session((parse_qs(u.query).get("session") or [""])[0])
                return self.send(200, screen(name), "image/jpeg")
            self.json(404, {"error": "not found"})
        self.handle_one(go)

    def do_POST(self):
        def go():
            n = self.headers.get("Content-Length") or "0"
            if not n.isdigit():
                raise Bad("bad Content-Length")
            n = int(n)
            if n > MAX_BODY:
                self.close_connection = True
                return self.json(413, {"error": "body too large"})
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                raise Bad("body must be JSON")
            if not isinstance(body, dict):
                raise Bad("body must be a JSON object")
            path = urlsplit(self.path).path
            if path == "/act":
                return self.json(200, {"ok": True, "output": act(body)})
            if path == "/reset":
                wipe()
                return self.json(200, {"ok": True})
            if path == "/disable":
                wipe()
                try:
                    os.remove(self.token_file)
                except FileNotFoundError:
                    pass
                Handler.token = ""  # refuse everything from here on
                self.json(200, {"ok": True})
                threading.Timer(0.5, os._exit, (0,)).start()  # exit 0: Restart=on-failure leaves it down
                return
            self.json(404, {"error": "not found"})
        self.handle_one(go)


def selfcheck():
    def bad(fn, *a):
        try:
            fn(*a)
        except Bad:
            return True
        return False

    assert xdo("left_click", {"x": 10, "y": 20})[0] == "xdotool mousemove --sync 10 20 click --repeat 1 1".split()
    assert xdo("right_click", {"x": 1, "y": 2})[0][-2:] == ["1", "3"]
    assert xdo("double_click", {"x": 1, "y": 2})[0][-2:] == ["2", "1"]
    assert xdo("left_click", {"x": 99999, "y": -5})[0][3:5] == ["1279", "0"]
    assert xdo("left_click_drag", {"x1": 1, "y1": 2, "x2": 3, "y2": 4})[0] == \
        "xdotool mousemove --sync 1 2 mousedown 1 mousemove --sync 3 4 mouseup 1".split()
    assert xdo("scroll", {"x": 5, "y": 6, "direction": "up", "amount": 50})[0] == \
        "xdotool mousemove --sync 5 6 click --repeat 20 4".split()
    assert xdo("scroll", {"x": 5, "y": 6, "direction": "down"})[0][-2:] == ["3", "5"]
    assert xdo("type", {"text": "hi; rm -rf /"}) == (["xdotool", "type", "--delay", "12", "--file", "-"], "hi; rm -rf /")
    assert xdo("key", {"keys": "ctrl+L"})[0] == ["xdotool", "key", "--", "ctrl+L"]
    assert xdo("key", {"keys": "enter"})[0][-1] == "Return"
    assert bad(xdo, "key", {"keys": "a exec rm"}) and bad(xdo, "key", {"keys": "ctrl+"})
    assert bad(xdo, "key", {"keys": "--help"}) and bad(xdo, "key", {"keys": ""})
    assert bad(xdo, "scroll", {"x": 1, "y": 1, "direction": "sideways"})
    assert bad(xdo, "left_click", {"x": "1", "y": 2}) and bad(xdo, "left_click", {"x": True, "y": 2})
    assert bad(xdo, "type", {"text": ""}) and bad(xdo, "exec", {})
    assert check_session("main") == "main" and check_session("a" * 24)
    for s in ("", "Main", "-x", "a" * 25, "../x", "a b", None, 1):
        assert bad(check_session, s), s
    assert check_url("https://example.com/a?b=c") and check_url("http://x.y")
    for u in ("file:///etc/passwd", "--renderer-cmd-prefix=sh", "javascript:alert(1)", "https://", "http://a b", None):
        assert bad(check_url, u), u
    assert clamp_command({"command": "ls", "timeoutSeconds": 9999, "outputKb": 9999}) == ("ls", 600, 256)
    assert clamp_command({"command": "ls", "timeoutSeconds": 0, "outputKb": 0}) == ("ls", 1, 1)
    assert clamp_command({"command": "ls"}) == ("ls", 60, 16)
    assert bad(clamp_command, {"command": " "}) and bad(clamp_command, {"command": "ls", "outputKb": "1"})
    assert finish_output(b"abcdef", 3, 0, 5) == "abc\n[output truncated]\n[exit code 0]"
    assert finish_output(b"ok\n", 10, 2, 5) == "ok\n[exit code 2]"
    assert finish_output(b"", 10, None, 5) == "[timed out after 5 s]"
    assert check_bearer("Bearer s3cret", "s3cret")
    for h in (None, "", "s3cret", "Bearer s3cre", "bearer s3cret", "Bearer s3cret "):
        assert not check_bearer(h, "s3cret"), h
    assert not check_bearer("Bearer ", "")
    print("ok")


def main():
    if "--selfcheck" in sys.argv:
        return selfcheck()
    a = sys.argv[1:]
    port = int(a[a.index("--port") + 1])
    Handler.token_file = a[a.index("--token-file") + 1]
    with open(Handler.token_file) as f:
        Handler.token = f.read().strip()
    if not Handler.token:
        sys.exit("empty token file")
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
