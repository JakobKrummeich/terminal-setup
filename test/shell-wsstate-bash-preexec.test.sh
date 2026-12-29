#!/usr/bin/env bash
# shellcheck disable=SC2016 # the single-quoted setups are expanded by the inner bash
# shell/wsstate.sh under bash-preexec (wezterm's /etc/profile.d/wezterm.sh loads
# it for login shells): bash-preexec owns the DEBUG trap and PROMPT_COMMAND, so
# wsstate must register in precmd_functions/preexec_functions and touch neither.
# A DEBUG trap of ours would replace bash-preexec's and silence every preexec
# hook, not only ours. Pinned for each of the three signals wsstate detects it by.
# No real bash-preexec here (no new dependency): each case fakes one signal and
# installs a stand-in DEBUG trap and PROMPT_COMMAND that must survive untouched.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
WSSTATE="$REPO/shell/wsstate.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

state_after() { # <setup> [after-source commands] → hooks, DEBUG trap and PROMPT_COMMAND after sourcing wsstate.sh
    env -u PROMPT_COMMAND -u bash_preexec_imported -u __bp_imported WSSTATE="$WSSTATE" \
        bash --norc --noprofile -c "$1"'
      __bp_preexec_invoke_exec() { :; }
      trap "__bp_preexec_invoke_exec" DEBUG
      PROMPT_COMMAND="__bp_precmd_invoke_cmd"
      . "$WSSTATE"
      echo "precmd=${precmd_functions[*]-}"
      echo "preexec=${preexec_functions[*]-}"
      printf "debug="; trap -p DEBUG
      echo "prompt=$PROMPT_COMMAND"
      '"${2-}"
}

expect() { # <name> <expected> <setup> [after-source commands]
    local got
    got="$(state_after "$3" "${4-}")"
    [ "$got" = "$2" ] || fail "$1: expected
$2
got
$got"
}

registered="precmd=__ws_precmd
preexec=__ws_preexec
debug=trap -- '__bp_preexec_invoke_exec' DEBUG
prompt=__bp_precmd_invoke_cmd"

expect "bash_preexec_imported set" "$registered" 'bash_preexec_imported=defined'
expect "__bp_imported set (older bash-preexec)" "$registered" '__bp_imported=defined'
expect "__bp_precmd_invoke_cmd defined" "$registered" '__bp_precmd_invoke_cmd() { :; }'

# The registered hooks report busy before a command and idle at the prompt.
expect "hooks emit busy/idle" "$registered
emit=busy
emit=idle" 'bash_preexec_imported=defined' '__ws_emit() { echo "emit=$1"; }; __ws_preexec; __ws_precmd'

# Control: without any signal wsstate takes the plain-bash path and DOES replace
# the DEBUG trap — proof that the fakes above can tell the two paths apart.
expect "no bash-preexec signal (control)" "precmd=
preexec=
debug=trap -- '__ws_preexec' DEBUG
prompt=__bp_precmd_invoke_cmd;__ws_prompt" ':'

printf 'PASS: wsstate under bash-preexec registers its hooks and leaves the DEBUG trap and PROMPT_COMMAND alone\n'
