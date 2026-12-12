#!/usr/bin/env bash
# install-pi.sh end to end: a failing optional step warns and the install still
# finishes (optional_step), so the steps after it — rtk link, wsstate hook — run.
# Fault: the fixture repo has no pi/pi-dash.service, so install_pi_dash_service
# dies on its unguarded template read — the "next unguarded command" class that
# per-command guards never close. Also covers the earlier-`sudo` leftover: a
# non-writable ~/.pi/agent/bin (rtk link) only warns (non-root only: root ignores
# file modes). Runs a copy of the installer against a fixture REPO and HOME; pi,
# node, rtk and systemctl are stubs, so neither the real ~ nor the user bus is touched.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="$(mktemp -d)"
cleanup() { chmod -R u+w "$FIXTURE" 2>/dev/null || true; rm -rf "$FIXTURE"; }
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

repo="$FIXTURE/repo dir"
mkdir -p "$repo/lib" "$repo/shell" "$repo/pi/extensions" "$repo/pi/themes"
cp "$ROOT/install-pi.sh" "$repo/"
cp "$ROOT/lib/install-common.sh" "$repo/lib/"
cp "$ROOT/shell/wsstate.sh" "$repo/shell/"
cp "$ROOT/pi/settings.json" "$repo/pi/"

bin="$FIXTURE/bin"
mkdir -p "$bin"
stub() { # <name> <sh body>
    printf '#!/bin/sh\n%s\n' "$2" > "$bin/$1"
    chmod +x "$bin/$1"
}
stub pi 'echo 99.0.0'
stub node 'exit 0'
stub rtk 'echo "rtk 1.0.1"'
# shellcheck disable=SC2016 # expanded by the stub at run time
stub systemctl 'echo "$*" >> "$SYSTEMCTL_LOG"'

home="$FIXTURE/home"
mkdir -p "$home"
printf 'user line\n' > "$home/.bashrc"
if [ "$(id -u)" -ne 0 ]; then
    mkdir -p "$home/.pi/agent/bin"
    chmod 555 "$home/.pi/agent/bin"
fi

status=0
out="$(HOME="$home" PATH="$bin:$PATH" SYSTEMCTL_LOG="$FIXTURE/systemctl.log" \
    bash "$repo/install-pi.sh" < /dev/null 2>&1)" || status=$?

[ "$status" -eq 0 ] || fail "install-pi.sh exited $status: $out"
[[ "$out" == *"WARN: install_pi_dash_service failed (exit 1)"* ]] || fail "missing step WARN: $out"
[ ! -e "$FIXTURE/systemctl.log" ] || fail "systemctl called after the failed template read"
if [ "$(id -u)" -ne 0 ]; then
    [[ "$out" == *"WARN: cannot link $home/.pi/agent/bin/rtk -> $bin/rtk"* ]] || fail "missing rtk link WARN: $out"
else
    [[ "$out" == *"LINKED: $home/.pi/agent/bin/rtk -> $bin/rtk"* ]] || fail "rtk not linked: $out"
fi
grep -qxF 'user line' "$home/.bashrc" || fail "user .bashrc content lost"
grep -qxF "[ -f \"$repo/shell/wsstate.sh\" ] && . \"$repo/shell/wsstate.sh\"" "$home/.bashrc" \
    || fail "wsstate hook not installed after the failed step: $(cat "$home/.bashrc")"
[[ "$(tail -n 1 <<< "$out")" == "Done. "* ]] || fail "install did not finish with Done.: $out"

printf 'PASS: install-pi.sh contains optional-step failures and finishes\n'
