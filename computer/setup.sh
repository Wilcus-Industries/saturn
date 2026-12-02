#!/usr/bin/env bash
# Turns a Debian-family Linux box on the user's tailnet into a Saturn computer.
# The Saturn server runs it once over ssh as `SATURN_PORT=<https port> bash -s`
# and writes to ssh's stdin, in this order:
#
#   1. this file
#   2. one line: the ssh user's password, for sudo (empty with passwordless sudo)
#   3. one line: the daemon's bearer token, minted by the server, matching
#      ^[A-Za-z0-9_-]{32,128}$ (base64url)
#   4. saturnd.py, then one line that is exactly __SATURND_EOF__
#
# bash reads a piped script one byte at a time, so when it reaches the last
# line (`main; exit`) the reads in main() get the data after it. Everything sits in
# main() so bash has parsed all of it before anything runs. The password and
# token are never echoed, exported or put in argv: sudo gets the password on
# stdin, the token goes to its file through a 0600 temp file.
#
# Result: saturnd at /opt/saturnd/saturnd.py, run by a system unit as the
# unprivileged user `saturn` (so a run_command is never root, even when the ssh
# user has passwordless sudo), listening on 127.0.0.1:<local port>, served at
# https://<magicdns>:$SATURN_PORT by `tailscale serve`. The token lives in
# /home/saturn/.saturnd/token; POST /disable deletes it and exits 0, and the
# unit's ConditionPathExists plus Restart=on-failure keep it down, so the
# daemon needs no sudo at all. Idempotent: a re-run upgrades the daemon and
# replaces the token. The last line printed is `SATURN_OK <magicdns> <port>`.
#
# Manual uninstall: sudo systemctl disable --now saturnd; sudo tailscale serve
# --https=<port> off; sudo rm -rf /etc/systemd/system/saturnd.service /opt/saturnd;
# sudo userdel -r saturn

main() {
  set -euo pipefail
  local PW TOKEN line found=0
  IFS= read -r PW || true
  IFS= read -r TOKEN || true
  SRC=$(mktemp) TOK=$(mktemp) UNIT=$(mktemp) # 0600; globals, so the EXIT trap still sees them
  trap 'rm -f "$SRC" "$TOK" "$UNIT"' EXIT
  while IFS= read -r line; do
    if [ "$line" = __SATURND_EOF__ ]; then found=1; break; fi
    printf '%s\n' "$line"
  done >"$SRC"
  exec </dev/null # nothing below may read the caller's stream

  fail() { echo "$*" >&2; exit 1; }
  [ "$found" = 1 ] || fail "Setup was cut off before the daemon arrived"
  [[ "$TOKEN" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || fail "Setup got a malformed token"
  [[ "${SATURN_PORT:-}" =~ ^[0-9]{1,5}$ ]] && [ "$SATURN_PORT" -ge 1 ] && [ "$SATURN_PORT" -le 65535 ] \
    || fail "SATURN_PORT must be a port number"
  printf '%s\n' "$TOKEN" >"$TOK"
  TOKEN=""

  # sudo reads the password from its stdin; the command itself gets /dev/null
  if [ "$(id -u)" = 0 ]; then
    as_root() { "$@"; }
  elif sudo -n true 2>/dev/null; then
    as_root() { sudo -n -- "$@"; }
  elif [ -n "$PW" ]; then
    printf '%s\n' "$PW" | sudo -S -p '' -v 2>/dev/null || fail "sudo didn't accept the password"
    as_root() { printf '%s\n' "$PW" | sudo -S -p '' -- sh -c 'exec "$@" </dev/null' sh "$@"; }
  else
    fail "sudo needs $(id -un)'s password"
  fi

  command -v apt-get >/dev/null || fail "This computer has no apt-get: setup supports Debian, Ubuntu and Raspberry Pi OS"
  command -v tailscale >/dev/null || fail "tailscale is not installed on this computer"
  command -v systemctl >/dev/null || fail "This computer has no systemd"

  echo "Installing packages"
  as_root env DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null
  local CHROME=chromium
  apt-cache show chromium >/dev/null 2>&1 || CHROME=chromium-browser
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
    xvfb openbox xdotool "$CHROME" imagemagick python3 >/dev/null

  echo "Installing the daemon"
  # the daemon (and every run_command) runs as `saturn`: an account somebody
  # made by hand could carry sudo, so only our own no-login one is accepted
  if id saturn >/dev/null 2>&1; then
    case "$(getent passwd saturn | cut -d: -f7)" in
      */nologin|*/false) ;;
      *) fail "This computer already has a login account named 'saturn'; rename or remove it first" ;;
    esac
    if id -nG saturn | tr ' ' '\n' | grep -qxE 'sudo|admin|wheel|root'; then
      fail "The 'saturn' account on this computer has administrator rights; remove them first"
    fi
  else
    as_root useradd --system --create-home --home-dir /home/saturn --shell /usr/sbin/nologin saturn
  fi
  as_root systemctl stop saturnd 2>/dev/null || true
  as_root install -D -m 644 -o root -g root "$SRC" /opt/saturnd/saturnd.py
  # an older `saturn` account may have its home elsewhere, in which case
  # /home/saturn does not exist yet and a bare `install -D` would leave it
  # root-owned: the daemon could then not create sessions/ or a browser profile
  if [ -e /home/saturn ]; then
    case "$(stat -c %U /home/saturn)" in
      root|saturn) ;;
      *) fail "/home/saturn on this computer belongs to another user; move it first" ;;
    esac
  fi
  as_root install -d -m 750 -o saturn -g saturn /home/saturn
  as_root install -d -m 700 -o saturn -g saturn /home/saturn/.saturnd
  as_root install -m 600 -o saturn -g saturn "$TOK" /home/saturn/.saturnd/token

  # saturnd is stopped, so its old port counts as free
  local LPORT
  LPORT=$(python3 -c 'import socket
for p in range(8410, 8510):
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", p)); print(p); break
    except OSError: pass
    finally: s.close()')
  [ -n "$LPORT" ] || fail "No free local port in 8410-8509"

  cat >"$UNIT" <<EOF
[Unit]
Description=Saturn computer (saturnd)
After=network.target
ConditionPathExists=/home/saturn/.saturnd/token

[Service]
User=saturn
Group=saturn
WorkingDirectory=/home/saturn
Environment=HOME=/home/saturn
ExecStart=/usr/bin/python3 /opt/saturnd/saturnd.py --port $LPORT --token-file /home/saturn/.saturnd/token
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  as_root install -m 644 -o root -g root "$UNIT" /etc/systemd/system/saturnd.service
  as_root systemctl daemon-reload
  as_root systemctl enable saturnd >/dev/null 2>&1
  as_root systemctl restart saturnd
  python3 -c 'import sys, time, urllib.request, urllib.error
for _ in range(40):
    try: urllib.request.urlopen("http://127.0.0.1:%s/status" % sys.argv[1], timeout=1)
    except urllib.error.HTTPError: sys.exit(0)  # 401 without a token: it is up
    except OSError: time.sleep(0.5)
sys.exit(1)' "$LPORT" || fail "saturnd did not start (see: journalctl -u saturnd)"
  echo "saturnd is listening on 127.0.0.1:$LPORT"

  echo "Publishing it on the tailnet"
  local STATUS DNS
  STATUS=$(as_root tailscale status --json) || fail "tailscale is not running on this computer"
  DNS=$(printf '%s' "$STATUS" | python3 -c 'import json, sys
s = json.load(sys.stdin)
print(s["Self"]["DNSName"].rstrip(".") if s.get("CertDomains") else "")')
  [ -n "$DNS" ] || fail "HTTPS certificates are off for this tailnet: turn on HTTPS in the Tailscale admin console (DNS page), then run setup again"
  as_root tailscale serve --https="$SATURN_PORT" off >/dev/null 2>&1 || true
  # timeout: serve waits forever for an admin to approve it when the tailnet needs that
  as_root timeout 60 tailscale serve --bg --https="$SATURN_PORT" "http://127.0.0.1:$LPORT" >/dev/null \
    || fail "tailscale serve failed: check that HTTPS and Serve are enabled for this tailnet"

  echo "SATURN_OK $DNS $SATURN_PORT"
}
main; exit # one line: every line after it is data for main's reads
