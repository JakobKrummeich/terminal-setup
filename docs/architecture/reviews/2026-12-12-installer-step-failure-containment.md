# Installer: contain optional-step failures at the step boundary, not per command

**Date:** 2026-12-12
**Scope:** `lib/install-common.sh`, `install-pi.sh`, `install-terminal.sh`, `test/*.test.sh` (installer tests)
**Status:** Adopted — implemented
Steps 1–4 (`optional_step`, both installers, `test/install-step-policy.test.sh`): ceb0df6, cba4f0f, 236ac16, c15b12d.
Deviations: `optional_step` runs `"$BASH"`, not a PATH lookup of `bash`; the rtk-link repro below
was already guarded by `c71608e`, so the end-to-end tests (`test/install-pi-optional-steps.test.sh`,
`test/install-terminal-optional-steps.test.sh`) fail a step through a missing `pi/pi-dash.service`
template and a failing `cat` stub instead. The code is authoritative; the snippets below are the proposal.

## Context

Evidence from the weekly review (`review-evidence-20261212-033728`, human commits only;
maintenance-agent commits excluded unless stated):

| module | commits 90d | commits 365d | fix commits 365d | fix share | cross share 180d |
|---|---|---|---|---|---|
| `lib` (= `lib/install-common.sh`, 354 LOC, one file) | 20 | 32 | 17 | **53%** | 0.94 |
| `test` (shell installer tests) | 27 | 34 | 18 | 53% | 0.91 |
| `pi/extensions/lib` | 65 | 92 | 35 | 38% | 0.92 |
| `pi/extensions` | 50 | 100 | 35 | 35% | 0.80 |
| `pi/extensions/test` | 96 | 129 | 45 | 35% | 0.83 |

- `lib` ↔ `test` co-change: 25 commits, support 0.78. Code-with-its-tests coupling is
  expected; what matters is *what* those commits are (below).
- Counting all authors, `lib/install-common.sh` is the **most-changed file in the repo** in
  the last 90 days (29 commits; next is `pi/extensions/lib/child-session.ts` with 25).

Candidates looked at and not chosen:

- `pi/extensions/lib` ↔ `pi/extensions/test` (75, 0.82) is production code moving with its
  tests. Not a boundary problem.
- `pi/extensions` ↔ `pi/extensions/lib` (53, 0.58). At file level the top pairs are
  `subagent.ts`↔`lib/child-session.ts` (16), `context-cap.ts`↔`lib/child-session.ts` (9) and
  `explore.ts`↔`subagent.ts` (8). Almost all of these co-changes are early feature commits
  from Aug 2026 (`04d2d1e`, `147f59f`, `af2e323`, `1523ec1`) or the Sept 2026 splits that
  already fixed the problem (`f9f1f95` "child-session: split into
  child-types/create/reopen/runs/busy", `8c15ae3`, `8926fa3`). Those boundaries are now
  machine-checked by `pi/extensions/test/tools/.dependency-cruiser.cjs` (`no-circular`,
  `lib-not-to-toplevel-extension`, `daemon-closure-no-pi`, `prod-not-to-test`), each rule
  proven by `depcruise-selftest.sh`. Since October, changes there have been one fix per file.
  Nothing structural is left to propose.

## Finding

**The installer has no failure boundary between its steps.** Both entry points run under
`set -euo pipefail` and call the step functions in sequence:

```
# install-pi.sh                      # install-terminal.sh
warn_if_run_with_sudo                install_wezterm
warn_if_pi_too_old                   install_tmux
install_pi                           install_shell_wsstate
install_pi_dash_service
install_rtk
install_shell_wsstate
```

Most of these steps are *optional by documented intent*. The source says so in each one:
"Warning only — must never abort the installer (set -e callers)" (`warn_if_pi_too_old`);
"Warn, never abort: rtk and the wsstate hook still follow in install-pi.sh"
(`install_pi_dash_service`); "Warn, never abort: this is the last step of both set -e
installers" (`install_shell_wsstate`). Nothing enforces that policy. Each step enforces it
separately, one command at a time, with `|| …; return 0` guards. Any command left unguarded
aborts the whole installer and skips every later step. A new host environment (busybox,
Nix home-manager, a Docker bind mount, a leftover from `sudo`) then turns up a new unguarded
command.

The history shows this one defect class fixed six times, five of them within three weeks:

| commit | date | step | unguarded command that aborted the installer |
|---|---|---|---|
| `d36b381` | 2026-09-28 | `warn_if_pi_too_old` | `sort -V` (missing on some hosts) |
| `d9b366b` | 2026-11-23 | `install_shell_wsstate` | write to a read-only `~/.bashrc` (home-manager) |
| `54c78e9` | 2026-11-24 | `install_shell_wsstate` | `readlink -f` on a dangling `.bashrc` link |
| `9057fd5` | 2026-11-26 | `install_shell_wsstate` | busybox `chmod --reference` |
| `750b513` | 2026-12-09 | `install_shell_wsstate` | final `mv` onto a bind-mounted `.bashrc` (EBUSY) |
| `ec3143a` | 2026-12-11 | `install_pi_dash_service` | `printf > unit` when the unit is root-owned (earlier `sudo` run) |

**The class is still open.** I reproduced this during the review. With an rtk already on PATH
and a non-writable `~/.pi/agent/bin` (the same "earlier `sudo ./install-pi.sh`" situation
`ec3143a` handles for the unit file), the last line of `install_rtk` aborts:

```
$ HOME=<fixture> PATH=<stub rtk>:$PATH REPO=. bash -euo pipefail -c '. lib/install-common.sh; install_rtk; echo AFTER-RTK'
ln: failed to create symbolic link '<fixture>/.pi/agent/bin/rtk': Permission denied
exit=1          # AFTER-RTK never printed → install_shell_wsstate would never run
```

The command is `mkdir -p ~/.pi/agent/bin && ln -sfn "$rtk_bin" ~/.pi/agent/bin/rtk`. Other
unguarded candidates of the same kind: `node_bin="$(readlink -f "$node_bin")"` and
`unit_content="$(<"$REPO/pi/pi-dash.service")"` in `install_pi_dash_service`.

**Why one small fix cannot close it:** every fix so far guarded one command, and the next
environment finds the next one. The policy is "this step may fail, the installer may not".
It belongs at the boundary the orchestrator controls, the call of each step. Today it lives
in prose comments inside each step body, where neither review nor the gates can check it.

One bash detail keeps the obvious fix from working (verified):
`( step ) || echo WARN` and `step || echo WARN` **switch off `set -e` inside the step**. Bash
ignores `-e` for any function or subshell run in a `||`/`if` context. The step then runs past
its own failures, which is worse than aborting. `install_rtk_from_url` already runs this way:
it is called inside an `elif` condition, so it has to use explicit `return 1` after every
command.

**Blast radius:** every install on every host and container (`install-pi.sh` and
`install-terminal.sh` are the only entry points of the repo). An abort leaves a half-installed
setup with no summary line. The cost also lands on the maintenance budget: 5 of the 11
maintenance-agent commits to `lib/install-common.sh` were spent on this class.

## Proposal

### Target state

`lib/install-common.sh` gets one literal helper, `optional_step`. It runs a step function in
a **fresh** `bash -euo pipefail` process, so `-e` is fully honored *inside* the step. If the
step fails, it prints one WARN line and returns 0:

```bash
# WHY a child bash, not `( "$1" ) || …`: bash ignores set -e inside any function or
# subshell run in a `||`/`if` context, so the step would run on past its own failures.
# A fresh process honors -e; only its exit status crosses the boundary.
optional_step() { # optional_step <step-function>: failure → WARN, never aborts the installer
    local status=0
    REPO="$REPO" bash -euo pipefail -c '. "$REPO/lib/install-common.sh"; "$1"' _ "$1" || status=$?
    if [ "$status" -ne 0 ]; then
        echo "WARN: $1 failed (exit $status) — skipped; fix the error above and re-run"
    fi
}
```

The entry points name the policy at each call site:

```bash
# install-pi.sh
warn_if_run_with_sudo                 # required: trivial, must print first
optional_step warn_if_pi_too_old
install_pi                            # required: the links ARE the install; fail loudly
optional_step install_pi_dash_service
optional_step install_rtk
optional_step install_shell_wsstate
```

The step order is unchanged; only the call form changes.

**Required steps** (`install_pi`, `install_wezterm`, `install_tmux`, `warn_if_run_with_sudo`)
keep today's abort-on-failure. They create the symlinks that are the point of the installer.
**Optional steps** are everything else. The existing per-command guards stay: they give the
specific, actionable messages ("add `[ -f … ] && . …` by hand"). `optional_step` is the
backstop for the guard nobody has written yet.

The steps share no shell state: each one reads only `REPO`, `HOME` and the constants defined
when the file is sourced (`PI_MIN_VERSION`, `RTK_VERSION`). Re-sourcing in the child bash
therefore changes nothing on success paths. Output passes through unchanged.

### Steps (each ≈ one daily-agent run, behavior-preserving on every success path)

1. **Add `optional_step` with its own test, and no callers yet.** Put the helper above into
   `lib/install-common.sh` and add `test/install-optional-step.test.sh`. The test uses a
   fixture `REPO` whose `lib/install-common.sh` defines three steps and pins four behaviors:
   (a) a step that succeeds keeps its stdout and returns 0, with no WARN;
   (b) a step that runs `false` mid-body returns 0 and prints `WARN: <name> failed (exit 1)`;
   (c) inside that failing step, the command after `false` did **not** run, which proves
   `-e` is honored in the step;
   (d) the caller's next command runs.
   Size: about 15 lines of library code and 50 lines of test.
2. **Route `install-pi.sh`'s optional steps through `optional_step`.** Wrap
   `warn_if_pi_too_old`, `install_pi_dash_service`, `install_rtk` and `install_shell_wsstate`.
   Add the reproduced case as a regression test, end to end: run `install-pi.sh` with a
   fixture `HOME`, a stub `rtk` on PATH, a stub `systemctl` (as
   `test/pi-dash-service-install.test.sh` does, so the real user bus is never touched) and a
   non-writable `$HOME/.pi/agent/bin`. Assert exit 0, `WARN: install_rtk failed`, the wsstate
   block present in the fixture `.bashrc`, and the final `Done.` line.
3. **Route `install-terminal.sh`'s `install_shell_wsstate` through `optional_step`.** Add a
   one-case test: a fixture `HOME` whose `.bashrc` cannot be rewritten still ends in `Done.`.
4. **Add the fitness function below** (`test/install-step-policy.test.sh`). It is green once
   steps 2–3 have landed. Add a one-line WHY to the README "install" section: optional steps
   warn, required steps abort.

Optional later cleanup, not part of this proposal: delete per-command guards that only
existed to avoid the abort and give no actionable message. Do this only one at a time,
each with its existing test kept green.

## Fitness function

`test/install-step-policy.test.sh` (picked up automatically by the existing `shell-tests`
gate `for t in test/*.test.sh`). It reads no installer source. It runs copies of the real
`install-pi.sh` and `install-terminal.sh` against a fixture `REPO`. The fixture's
`lib/install-common.sh` sources the real library, so the real `optional_step` is used, and
then replaces every function the library defines (found with `declare -F`) with a stub that
logs its name and fails on demand. The oracle is the policy above: only the four required
steps may abort, and any other step's failure gives a WARN and the install still finishes:

```bash
#!/usr/bin/env bash
# Every installer step is either REQUIRED (its failure aborts: it creates the links the
# installer exists for) or contained by optional_step (failure → WARN, install finishes).
# WHY: six "X aborts the set -e installer" fixes (d36b381 … ec3143a) were per-command
# guards; this pins the policy at the step boundary instead. See
# docs/architecture/reviews/2026-12-12-installer-step-failure-containment.md
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export REAL_REPO="$ROOT" STEP_LOG="$tmp/steps.log" FAIL=""
export REQUIRED="install_pi install_wezterm install_tmux warn_if_run_with_sudo"

mkdir -p "$tmp/lib" "$tmp/home"
cp "$ROOT/install-pi.sh" "$ROOT/install-terminal.sh" "$tmp/"
cat > "$tmp/lib/install-common.sh" <<'EOF'
. "$REAL_REPO/lib/install-common.sh"
fns="$(declare -F | awk '$3 != "optional_step" { print $3 }')"
stub() { # FAIL=optional: every non-required step fails; FAIL=<name>: only that one fails
    echo "$1" >> "$STEP_LOG"
    case "$FAIL" in
        optional) [[ " $REQUIRED " == *" $1 "* ]] || return 1 ;;
        "$1") return 1 ;;
    esac
}
for fn in $fns; do eval "$fn() { stub $fn; }"; done
EOF
run() { FAIL="$2"; : > "$STEP_LOG"; HOME="$tmp/home" bash "$tmp/$1" > "$tmp/out" 2>&1 < /dev/null; }

: > "$tmp/all-called"
for entry in install-pi.sh install-terminal.sh; do
    run "$entry" optional || fail "$entry aborted when only optional steps failed: $(cat "$tmp/out")"
    mv "$tmp/out" "$tmp/contained"
    grep -q '^Done\.' "$tmp/contained" || fail "$entry did not finish with optional steps failing"
    sort -u "$STEP_LOG" > "$tmp/called"; cat "$tmp/called" >> "$tmp/all-called"
    while read -r fn; do
        if [[ " $REQUIRED " == *" $fn "* ]]; then
            ! run "$entry" "$fn" || fail "$entry kept going after required step $fn failed"
            ! grep -q '^Done\.' "$tmp/out" || fail "$entry printed Done. after $fn failed"
        else
            grep -q "^WARN: $fn failed" "$tmp/contained" || fail "$entry: step $fn failed without a WARN"
        fi
    done < "$tmp/called"
done

# completeness: every install_*/warn_if_* step the library defines is run by some installer
for fn in $(REPO="$ROOT" bash -c '. "$REPO/lib/install-common.sh"; declare -F' | awk '{ print $3 }'); do
    [[ "$fn" =~ ^(install|warn_if)_ && "$fn" != install_rtk_from_url ]] || continue
    grep -qx "$fn" "$tmp/all-called" || fail "step $fn is defined but never run by an installer"
done
echo "PASS: install step policy"
```

A step added without the wrapper aborts the stubbed run before `Done.`, however its call is
spelled. A required step wrapped by mistake no longer aborts when it fails alone. Both make
the test fail. The other half of the guarantee (that `optional_step` really keeps `-e` on
inside the step) is `test/install-optional-step.test.sh` from step 1. Together they mean
that a new optional step cannot be added without the wrapper, and that the wrapper cannot
regress to the `||`-context version without a test failing.

## Alternatives rejected

- **Keep guarding commands one at a time (status quo).** Six fixes in three months, and a
  seventh instance reproduced in this review. The guards are correct but can never be
  complete: each new host environment finds the next unguarded command.
- **`step || echo WARN` or `( step ) || echo WARN`.** This looks equivalent but turns off
  `set -e` inside the step (verified: `s(){ false; echo ran-after-false; }; ( s ) || echo WARN`
  prints `ran-after-false`). A step that runs past a failed `mktemp` or `cd` is worse than
  one that aborts.
- **Drop `set -e` from the entry points.** Required steps (the links) should fail loudly, and
  the per-command guards inside steps rely on `-e` to stop at the first failure.
- **`trap … ERR` that downgrades errors to warnings.** An ERR trap fires per command and
  cannot cleanly skip "the rest of this step and resume at the next one" without
  constructed-name bookkeeping. It is also harder to find by grep than a literal
  `optional_step install_rtk`.
- **Split `lib/install-common.sh` into one file per step (rtk, wsstate, pi-dash …).** The
  file is large (354 LOC) and the top churn file, but its functions are already cohesive and
  separately tested. Splitting moves the code around without changing the failure boundary
  where the defects come from. It can be reconsidered on its own merits later.

## Non-goals

- No change to which steps exist, their order, their messages, or any per-command guard.
- No change to required steps: a failing link in `install_pi` / `install_wezterm` /
  `install_tmux` still aborts.
- Not a summary/exit-code redesign: the installer still exits 0 when only optional steps
  failed. A non-zero exit "with warnings" is a separate decision.
- Secondary finding, for a later run: `pi/extensions/test` grows fastest (12,885 lines added
  in 90 d; three test files at ~720–771 LOC). That is test-size decay, not a boundary problem.
