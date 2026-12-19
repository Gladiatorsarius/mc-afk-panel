#!/usr/bin/env bash
# Trusted low-cap kernel counter tests. Never run on a production/VPS host.
set -euo pipefail
umask 077
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo 'Resource-pressure tests require a disposable GitHub-hosted CI runner.' >&2
  exit 2
fi
fixture_dir=$(mktemp -d "${RUNNER_TEMP:?}/mc-panel-pressure.XXXXXXXX")
suffix=${fixture_dir##*.}
tasks=mc-panel-proof-tasks-$suffix.scope
memory=mc-panel-proof-memory-$suffix.scope
cleanup() {
  rc=$?
  trap - EXIT
  for scope in "$tasks" "$memory"; do
    if systemctl --user is-active --quiet "$scope"; then systemctl --user stop "$scope" || rc=1; fi
  done
  rm -rf -- "$fixture_dir" || rc=1
  exit "$rc"
}
trap cleanup EXIT
cc -static -O2 -Wall -Wextra -Werror test/script-boundary-fixture.c -o "$fixture_dir/probe"
# The trusted fixture checks the actual effective kernel values before trying one
# extra task or touching 32 MiB in a child. No untrusted script or userns needed.
systemd-run --user --scope --quiet --collect --unit="$tasks" --property=RuntimeMaxSec=10s \
  --property=TasksMax=1 "$fixture_dir/probe" tasks
# Keep the observer alive to read the kernel counter after the allocator is killed.
systemd-run --user --scope --quiet --collect --unit="$memory" --property=RuntimeMaxSec=10s \
  --property=OOMPolicy=continue --property=MemoryMax=25165824 --property=MemorySwapMax=0 --property=TasksMax=4 "$fixture_dir/probe" memory
