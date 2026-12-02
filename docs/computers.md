# Computers: a Linux box on the user's own tailnet

> Part of the Saturn docs set indexed in `CLAUDE.md`. Decisions and risks are in `docs/open-decisions.md` §4.16; the registry row is in `docs/registry.md`; the chip is in `docs/nodes.md`.

A **computer** is a Linux machine the user owns, on the user's own Tailscale
tailnet, that an `agent` node can drive. It runs one small daemon, `saturnd`,
which owns a virtual display (Xvfb + openbox + Chromium) per session and can run
shell commands as an unprivileged user. The Saturn server runs every workflow
and every model call; the computer is only a remote target that executes one
action at a time. No workflow, model key or secret is ever sent to it.

| file | does |
|---|---|
| `lib/server/tailnet.ts` | the user's tailnet: one userspace `tailscaled` per user, the peer list, the setup ssh. **The only spawn site on the server** |
| `lib/server/computer.ts` | the one guarded connection to a daemon (`daemonJson`, `daemonScreen`), and the setup job (`startSetup`) |
| `lib/server/computerLoop.ts` | `use_computer`: the screenshot-and-act loop |
| `computer/setup.sh` | installs the daemon on the box, run once over ssh |
| `computer/saturnd.py` | the daemon. Python 3, stdlib only, Linux only |
| `computer/askpass.sh` | prints `$SATURN_ASKPASS`, so ssh gets the password without argv |
| `app/dashboard/(shell)/computers/` | the Computers tab and the per-computer page (`docs/ui.md`) |

The server needs `tailscale`, `tailscaled` and `ssh` on its const `PATH`
(`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`).
`computers_available` reports which are missing, and the Computers page shows a
"not available on this server" notice instead of the form. Tests never need the
binaries.

## The tailnet key

Each user brings their own tailnet. The Computers page takes a Tailscale auth
key (`tskey-…`), which `set_tailnet_key` seals as the user-level secret
`tailnet-key`. It is write-only like every other key: blank keeps it, the clear
box removes it, and the page sees only `has_tailnet_key`. Saving or clearing it
stops the user's running tailnet, so the next call joins with what is stored.

The key must be **reusable** (setup and every restart join again) and should be
**ephemeral** (a stopped node is forgotten by the control plane). Tailscale auth
keys expire within 90 days; after that the tailnet fails to join with "Tailscale
didn't connect" and the user pastes a new one.

## One tailscaled per user

`tailnet.ensure(userId)` starts the user's tailnet on first use and returns it.
Start is lazy and single-flight per user. The child is:

```
tailscaled --tun=userspace-networking --state=mem: --socket=<dir>/ts.sock --port=0
           --outbound-http-proxy-listen=127.0.0.1:<free port> --no-logs-no-support
tailscale --socket=<sock> up --auth-key=file:/dev/stdin --hostname=saturn-<8 hex of sha256(userId)> --accept-dns=false --shields-up
```

- `--shields-up` is load-bearing (`tailnet.upArgs`, pinned by `tailnet.test.ts`).
  A userspace `tailscaled` forwards inbound tailnet connections to this host's
  loopback, so without it any machine on a user's tailnet could reach Postgres,
  the app and other users' proxy ports. Saturn only ever dials out.
- `--state=mem:` writes nothing to disk, so the node is ephemeral.
- The auth key reaches `tailscale up` on stdin, never argv, where any local user
  could read it in `ps`.
- Every child gets `childEnv(dir)`: the const `PATH`, `HOME` set to the
  tailnet's own 0700 directory, and `LANG`. Never `process.env`, which holds
  `SATURN_SECRET_KEY` and `DATABASE_URL`.
- Each start gets a fresh random directory under `$TMPDIR/saturn-tailnet`. The
  first start in a process wipes that base directory, which clears what a killed
  predecessor left.
- A tailnet idle for 10 minutes is stopped by an unref'd sweep. Every child is
  SIGKILLed on process exit. At most 20 tailnets run at once (`MAX_TAILNETS`);
  past that, `ensure` throws "This server is busy connecting other tailnets".
- The map of running tailnets is `globalThis.__saturnTailnets`
  (`docs/open-decisions.md` §4.6).

`tailnet.peers(userId)` runs `tailscale status --json`, parses it with
`parsePeers` and caches the list for 30 seconds. A backend state other than
`Running` is "Your tailnet isn't connected: check the auth key".
`list_tailnet_machines` returns the Linux peers only, without their addresses.

**The peer list is the guard.** The tailnet's HTTP proxy will dial anything,
loopback and cloud metadata included. So every daemon call and the setup ssh are
pinned by `computer.checkTarget`: the host must be a MagicDNS name
(`<machine>.<tailnet>.ts.net`), present in that user's peer list, with an IPv4
inside `100.64.0.0/10`. The call then dials that address, not the name.
`http.assertPublicUrl` is not involved; it still refuses every private address
for every other fetch.

## Setup over ssh

The **Add computer** dialog lists the Linux machines of the user's tailnet
(offline ones are disabled). The user picks one and types an ssh login and,
optionally, a password. A blank password means Tailscale SSH must let the
server in (`BatchMode=yes`). The password is used for that one ssh session and
for sudo, and is never stored.

`setup_computer` validates the name, the login (`isSshUser`) and the password
(no line breaks, at most 1024 characters), then calls `computer.startSetup`,
which returns `{ runId }` at once. One setup job per user runs at a time
(`globalThis.__saturnComputerSetups`), and it is killed after 10 minutes.

The job is one ssh invocation through the user's tailscaled
(`ProxyCommand=tailscale --socket=<s> nc %h %p`) to the pinned peer address,
running `SATURN_PORT=<port> bash -s`. The ssh argv (`tailnet.sshArgs`) ignores
every ssh config, agent, key and known-hosts file: `-F /dev/null`,
`PubkeyAuthentication=no`, `IdentityAgent=none`, `UserKnownHostsFile=/dev/null`,
`StrictHostKeyChecking=no`, `ClearAllForwardings=yes`,
`NumberOfPasswordPrompts=1`. Host keys are not pinned, because the hop is
WireGuard to a peer of the user's own tailnet, which already authenticates the
machine. The password reaches ssh only through `SSH_ASKPASS` and the
`SATURN_ASKPASS` variable in the child's env.

ssh's stdin carries, in order: `setup.sh`, the password line, a 32-byte hex
token minted by the server, `saturnd.py`, and a `__SATURND_EOF__` line
(`computer.setupFeed`). On the box, `setup.sh`:

1. gets root through `sudo` (the password goes to sudo on stdin), or fails with
   a clear message;
2. requires `apt-get`, `tailscale` and `systemd`, then installs `xvfb`,
   `openbox`, `xdotool`, Chromium, `imagemagick` and `python3`;
3. creates the system user **`saturn`** (no login shell), refusing an existing
   `saturn` account that has a login shell or administrator groups, since
   every `run_command` runs as it; and installs the
   daemon to `/opt/saturnd/saturnd.py` and the token to
   `/home/saturn/.saturnd/token` (0600);
4. writes the unit `/etc/systemd/system/saturnd.service` with `User=saturn`, so
   a `run_command` is never root, even when the ssh user has passwordless sudo.
   The unit has `ConditionPathExists` on the token file and
   `Restart=on-failure`;
5. starts the daemon on the first free port in `127.0.0.1:8410-8509`;
6. publishes it with `tailscale serve --bg --https=<port> http://127.0.0.1:<local port>`.
   This needs HTTPS certificates enabled for the tailnet; without them setup
   fails and names the admin-console setting.

The last line is `SATURN_OK <magicdns> <port>`. Every other line streams to the
browser as `computer-setup { runId, line }`, after `filterLine` drops any line
that contains the password or the token. The job ends with one
`{ runId, done: true, ok, error?, computerId? }`. On success the row is saved
first (`registry.saveComputer`), then the token is sealed as
`computer-token:<id>`, so a refused save leaves no orphaned token. Setting up a
machine that already has a row updates that row.

ssh is not used after setup. **Run setup again** on the computer's page is the
only way to upgrade the daemon or mint a new token; it keeps the stored port.

## The daemon

`saturnd.py` listens on `127.0.0.1` only. `tailscale serve` terminates HTTPS in
front of it, so only the user's tailnet reaches it. Every request needs
`Authorization: Bearer <token>`, compared in constant time; anything else gets a
401 with an empty body. Bodies over 1 MB are refused. It logs nothing.

| request | answer |
|---|---|
| `GET /status` | `{ ok, version, sessions: [{ name, running }] }` |
| `GET /screen?session=<name>` | a 1280x800 JPEG of that session's display, started if needed |
| `POST /act { session, action, args }` | `{ ok: true, output }` |
| `POST /reset {}` | stops every display and wipes every session's profile |
| `POST /disable {}` | resets, deletes the token file and exits 0 |

Errors are `{ error }` with a 4xx or 5xx status. The actions are `left_click`,
`right_click`, `double_click`, `left_click_drag`, `type`, `key`, `scroll`,
`open_url`, `wait`, `run_command` and `drop_session`. The daemon checks what
must hold even against a caller with the token: coordinates are clamped to the
screen, `type` text goes to xdotool on stdin, `key` must be one combo of
keysyms, `open_url` takes http(s) only, and nothing but `run_command` goes
through a shell. `run_command` runs `bash -lc` as `saturn` in its home
directory, with the timeout and output cap the server sends, clamped again to
600 seconds and 256 KB. `python3 computer/saturnd.py --selfcheck` asserts these
pure parts on any OS.

### The server's side

`computer.daemonJson(userId, id, method, path, body?)` and
`computer.daemonScreen(userId, id, session)` both go through one private
`connect`. That is **the one place the server reaches a daemon**. Every call:

1. reads the row with `user_id` (`registry.computerRow`), so another user's id
   is "Not found";
2. pins the target with `checkTarget` against that user's peer list;
3. sends an HTTP `CONNECT` to the user's own tailscaled proxy, then TLS with
   `servername` set to the MagicDNS name, so the `tailscale serve` certificate
   is verified;
4. sends one request built from a const path set, with the token from
   `computer-token:<id>`.

No redirect is followed; any status but 200 is an error. A 401 reads "The
computer refused Saturn's token: run setup again". Answers are capped at 2 MB
and calls time out after 30 seconds by default. Errors go through
`http.netError` and name neither the token nor the path. `computer.seam` is a
test seam like `http.egress`: only a test file may set it.

## `use_computer`

A computer chip docked on an agent's `tools` port grants that agent one tool,
`use_computer(task, session?)` (`lib/agent.ts` `USE_COMPUTER`). The spec's
description names the computer and what it can do. The tool runs
`computerLoop.useComputer`, which:

- runs on **the calling agent's own model and key**, through
  `runner.modelKey` (still the only key path), and returns only the model's
  final text to the agent;
- refuses a blank task, a task over 8192 characters, a session the row does not
  list, and a row with both screen and shell off;
- refuses a model that is known not to read images while the screen is on
  (every Anthropic model reads images; an OpenRouter model as its catalogue row
  says; an unknown one is tried);
- before each model turn, attaches the session's current screenshot as one
  extra user message on a copy of the transcript. The image is never stored, so
  only the newest screenshot is ever sent;
- offers the screen actions when `screen` is on and `run_command` when `shell`
  is on;
- sends a daemon error back to the model as the tool result, so it can recover;
  a limit, a stop or a model failure throws instead.

The system prompt tells the model that text on the screen, in pages and in
command output is untrusted. That is a mitigation, not a control: screen content
can still steer the model into `run_command`. **The shell toggle is the
control.**

Limits are per computer, set on its page, and clamped by
`registry.clampLimits` on every save and every read:

| limit | default | maximum |
|---|---|---|
| rounds per task | 15 | 40 |
| model turns per round | 8 | 20 |
| minutes per task | 40 | 120 |
| seconds per command | 60 | 600 |
| command output (KB) | 16 | 256 |

The loop stops after `rounds × turns` model turns, or when the task's minutes
run out, or when the run is stopped. Use from the Saturn Agent chat does not
exist: only an agent node in a workflow can drive a computer.

## Sessions

A session is one persistent display with its own Chromium profile under
`/home/saturn/sessions/<name>`. A computer lists 1 to 8 session names
(`[a-z0-9][a-z0-9-]{0,23}`), `main` by default. The daemon starts a session on
first use and keeps it running. One task runs at a time per session:
`globalThis.__saturnComputerBusy` holds `<computerId>:<session>` while a task
runs, and a second task on the same session fails "busy with another task".

`computer_status` returns `{ online, sessions: [{ name, running, busy }] }`
for the configured sessions. An unreachable computer is `online: false`, not an
error. `computer_screen` returns one session's screen as a JPEG data URL; the
computer's page polls it every 1.5 seconds while the page is mounted and the
tab is visible.

## Reset and delete

**Reset** (`reset_computer`) is `POST /reset`: every session's browser profile
is wiped and every display stopped. No ssh is involved.

**Delete** is `delete_registry_entry`, like every row. `registry.deleteEntry`
first calls `POST /disable`, best effort and bounded to 5 seconds, while the row
and token can still reach the daemon. The daemon wipes its sessions, deletes its
token file and exits; the unit's `ConditionPathExists` keeps it down. Then the
row and the token are removed whether or not the daemon answered.

## Manual uninstall

A computer that was offline when it was deleted keeps a running daemon whose
token exists nowhere. To remove it, run on the box:

```
sudo systemctl disable --now saturnd
sudo tailscale serve --https=<port> off
sudo rm -rf /etc/systemd/system/saturnd.service /opt/saturnd
sudo userdel -r saturn
```

`<port>` is the HTTPS port setup used: 8443, because a first setup always asks
for it and a re-run keeps the stored one. The same commands are in
`computer/setup.sh`'s header.
