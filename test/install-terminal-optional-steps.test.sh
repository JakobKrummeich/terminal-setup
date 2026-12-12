#!/usr/bin/env bash
# install-terminal.sh end to end: when ~/.bashrc cannot be rewritten in a way the
# per-command guards of install_shell_wsstate do not cover, the installer still
# warns and finishes (optional_step). Fault: the write of the new hook block fails
# (a `cat` stub that fails like a full disk). Runs a copy of the installer against
# a fixture REPO and HOME, so the wezterm/tmux links never touch the real ~.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

repo="$FIXTURE/repo dir"
mkdir -p "$repo/lib" "$repo/shell"
cp "$ROOT/install-terminal.sh" "$repo/"
cp "$ROOT/lib/install-common.sh" "$repo/lib/"
cp "$ROOT/shell/wsstate.sh" "$repo/shell/"

bin="$FIXTURE/bin"
mkdir -p "$bin"
printf '#!/bin/sh\necho "cat: write error: No space left on device" >&2\nexit 1\n' > "$bin/cat"
chmod +x "$bin/cat"

home="$FIXTURE/home"
mkdir -p "$home"
printf 'user line\n' > "$home/.bashrc"

status=0
out="$(HOME="$home" PATH="$bin:$PATH" bash "$repo/install-terminal.sh" < /dev/null 2>&1)" || status=$?

[ "$status" -eq 0 ] || fail "install-terminal.sh exited $status: $out"
[[ "$out" == *"WARN: install_shell_wsstate failed (exit 1)"* ]] || fail "missing step WARN: $out"
[ "$(< "$home/.bashrc")" = "user line" ] || fail ".bashrc changed: $(< "$home/.bashrc")"
[ "$(readlink "$home/.tmux.conf")" = "$repo/tmux/tmux.conf" ] || fail "tmux link missing: $out"
[[ "$(tail -n 1 <<< "$out")" == "Done. "* ]] || fail "install did not finish with Done.: $out"

printf 'PASS: install-terminal.sh contains an install_shell_wsstate failure and finishes\n'
