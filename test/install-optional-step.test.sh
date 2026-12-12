#!/usr/bin/env bash
# optional_step: an optional installer step's failure becomes one WARN line and the
# set -e installer goes on — while -e stays ON inside the step. The `( step ) || …`
# form would pass (a), (b) and (d) but run on past the failure, so (c) is the case
# that pins the child-bash design. The fixture REPO path has a space on purpose:
# the child re-sources "$REPO/lib/install-common.sh" through bash -c.
set -euo pipefail

FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT
REAL_LIB="$(cd "$(dirname "$0")/.." && pwd)/lib/install-common.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

repo="$FIXTURE/repo dir"
mkdir -p "$repo/lib"
cat > "$repo/lib/install-common.sh" <<'EOF'
. "$REAL_LIB"
step_ok() { echo "ok-output from $REPO"; }
step_fails() { echo "before-false"; false; echo "ran-after-false"; }
step_exit3() { (exit 3); echo "ran-after-exit3"; }
EOF

out="$(REPO="$repo" REAL_LIB="$REAL_LIB" bash -euo pipefail -c '
  . "$REPO/lib/install-common.sh"
  optional_step step_ok
  echo "status-ok=$?"
  optional_step step_fails
  echo "status-fails=$?"
  optional_step step_exit3
  echo "CALLER-CONTINUED"
' 2>&1)" || fail "caller aborted: $out"

# (a) a succeeding step keeps its stdout (and sees REPO), returns 0, no WARN
[[ "$out" == *"ok-output from $repo"$'\n'"status-ok=0"* ]] || fail "(a) step_ok output/status: $out"
[[ "$out" != *"WARN: step_ok"* ]] || fail "(a) step_ok warned: $out"
# (b) a step failing mid-body returns 0 and prints one WARN naming it and its status
[[ "$out" == *"before-false"* ]] || fail "(b) step_fails did not run: $out"
[[ "$out" == *"WARN: step_fails failed (exit 1)"* ]] || fail "(b) missing WARN: $out"
[[ "$out" == *"status-fails=0"* ]] || fail "(b) optional_step did not return 0: $out"
[[ "$out" == *"WARN: step_exit3 failed (exit 3)"* ]] || fail "(b) exit status not passed through: $out"
# (c) -e is honored inside the step: nothing after the failing command ran
[[ "$out" != *"ran-after-false"* ]] || fail "(c) step_fails ran past its failure (set -e off in the step): $out"
[[ "$out" != *"ran-after-exit3"* ]] || fail "(c) step_exit3 ran past its failure: $out"
# (d) the caller's next command runs
[[ "$out" == *"CALLER-CONTINUED" ]] || fail "(d) caller did not continue: $out"

printf 'PASS: optional_step contains step failures as WARN and keeps set -e inside the step\n'
