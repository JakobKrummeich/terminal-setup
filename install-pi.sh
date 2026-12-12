#!/bin/bash
# Install pi-side config: pi extensions/themes/skills/settings, rtk, shell wsstate hook.
# Use inside containers or anywhere pi runs. Does not install/link WezTerm or tmux.
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/install-common.sh
. "$REPO/lib/install-common.sh"

# Optional steps run through optional_step: their failure warns, the install goes on.
# Required steps abort: the links are what the installer exists for.
warn_if_run_with_sudo                 # required: trivial, must print first
optional_step warn_if_pi_too_old
install_pi                            # required: the links ARE the install; fail loudly
optional_step install_pi_dash_service
optional_step install_rtk
optional_step install_shell_wsstate

echo "Done. pi config installed. Restart pi to reload extensions; restart shell or source shell/wsstate.sh for current shell status."
