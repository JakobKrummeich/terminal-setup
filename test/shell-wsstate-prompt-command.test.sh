#!/usr/bin/env bash
# shellcheck disable=SC2016 # the single-quoted setups are expanded by the inner bash
# shell/wsstate.sh in plain bash (no bash-preexec): __ws_prompt must be the LAST
# PROMPT_COMMAND entry, else the DEBUG trap reports any entry after it as a user
# command and the pane shows busy at an idle prompt. Pinned for both forms bash
# allows (string and array), including a re-sourced .bashrc whose earlier line
# appends to PROMPT_COMMAND again.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
WSSTATE="$REPO/shell/wsstate.sh"
FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

prompt_command_after() { # <bash setup sourcing "$WSSTATE"> → declare -p PROMPT_COMMAND
    env -u PROMPT_COMMAND -u bash_preexec_imported -u __bp_imported WSSTATE="$WSSTATE" \
        bash --norc --noprofile -c "$1"'
      declare -p PROMPT_COMMAND'
}

expect() { # <name> <setup> <expected declare -p output>
    local got
    got="$(prompt_command_after "$2")"
    [ "$got" = "$3" ] || fail "$1: expected $3, got $got"
}

expect "unset" '. "$WSSTATE"' 'declare -- PROMPT_COMMAND="__ws_prompt"'
expect "string, appended last" 'PROMPT_COMMAND="a;b"; . "$WSSTATE"' 'declare -- PROMPT_COMMAND="a;b;__ws_prompt"'
expect "string, re-sourced unchanged" 'PROMPT_COMMAND=a; . "$WSSTATE"; . "$WSSTATE"' \
    'declare -- PROMPT_COMMAND="a;__ws_prompt"'
expect "string, re-sourced after another append" \
    'PROMPT_COMMAND=a; . "$WSSTATE"; PROMPT_COMMAND="$PROMPT_COMMAND;b"; . "$WSSTATE"' \
    'declare -- PROMPT_COMMAND="a;b;__ws_prompt"'
expect "string, ours first and duplicated" 'PROMPT_COMMAND="__ws_prompt;a;__ws_prompt;__ws_prompt;b"; . "$WSSTATE"' \
    'declare -- PROMPT_COMMAND="a;b;__ws_prompt"'
expect "string, trailing empty segment after ours" 'PROMPT_COMMAND="a;__ws_prompt;"; . "$WSSTATE"' \
    'declare -- PROMPT_COMMAND="a;__ws_prompt"'
expect "string, trailing separator before ours" 'PROMPT_COMMAND="a; "; . "$WSSTATE"' \
    'declare -- PROMPT_COMMAND="a;__ws_prompt"'
expect "array, re-sourced after another append" \
    'PROMPT_COMMAND=(a); . "$WSSTATE"; PROMPT_COMMAND+=(b); . "$WSSTATE"' \
    'declare -a PROMPT_COMMAND=([0]="a" [1]="b" [2]="__ws_prompt")'

# ── end to end: an interactive bash ends idle at its prompt ─────────
# Reads commands from stdin; each line is followed by a prompt (PROMPT_COMMAND).
# Re-sourced with a non-idempotent appender, then one command, then EOF at the
# prompt: the last state reported must be idle.
log="$FIXTURE/emits"
printf '%s\n' \
    'other() { :; }' \
    "PROMPT_COMMAND=other; . '$WSSTATE'; PROMPT_COMMAND=\"\$PROMPT_COMMAND;other\"; . '$WSSTATE'; __ws_emit() { echo \"\$1\" >> '$log'; }" \
    'true' \
    | env -u PROMPT_COMMAND -u bash_preexec_imported -u __bp_imported HISTFILE="$FIXTURE/history" bash --norc --noprofile -i >/dev/null 2>&1 || true
emits="$(tr '\n' ' ' < "$log")"
[ "$emits" = "idle busy idle " ] || fail "interactive bash: expected 'idle busy idle ', got '$emits'"

printf 'PASS: wsstate keeps __ws_prompt last in PROMPT_COMMAND (string and array forms)\n'
