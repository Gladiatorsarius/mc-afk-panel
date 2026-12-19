#!/usr/bin/bash
# Trusted pre-exec launcher in a fresh namespace and delegated scope.
set -euo pipefail
NODE=$1
RUNNER=$2
GUARD=$3
SCOPE=$4
MEMORY_BYTES=$5
TASKS=$6
CPU_SECONDS=$7
ADDRESS_SPACE_KB=$8
NO_FILE=$9
HEAP_MB=${10}
SWAP_BYTES=${11}
shift 11
# Check effective cgroup settings before script code starts. Never fall back to
# the parent unit, a systemd setting that was ignored, or a non-delegated host.
IFS=: read -r HIERARCHY CONTROLLERS CGROUP < /proc/self/cgroup
CGROOT="/sys/fs/cgroup$CGROUP"
if [[ "$HIERARCHY" != 0 || "$CGROUP" != */"$SCOPE" ]] ||
   [[ ! -r "$CGROOT/memory.max" || ! -r "$CGROOT/pids.max" || ! -r "$CGROOT/memory.swap.max" ]] ||
   [[ $(<"$CGROOT/memory.max") != $MEMORY_BYTES || $(<"$CGROOT/pids.max") != $TASKS ||
      $(<"$CGROOT/memory.swap.max") != $SWAP_BYTES ]]; then
  printf '%s\n' 'script scope limits not enforced' >&2
  exit 78
fi
ROOT=/tmp/mc-script-root
/usr/bin/mount -t tmpfs -o nosuid,nodev,size=2m tmpfs /tmp
/bin/mkdir -p "$ROOT/app"
: > "$ROOT/node"
/usr/bin/mount --bind "$NODE" "$ROOT/node"
/usr/bin/mount -o remount,bind,ro "$ROOT/node"
: > "$ROOT/guard"
/usr/bin/mount --bind "$GUARD" "$ROOT/guard"
/usr/bin/mount -o remount,bind,ro "$ROOT/guard"
: > "$ROOT/app/runner.js"
/usr/bin/mount --bind "$RUNNER" "$ROOT/app/runner.js"
/usr/bin/mount -o remount,bind,ro "$ROOT/app/runner.js"
for lib in "$@"; do
  DIR="${lib%/*}"
  /bin/mkdir -p "$ROOT$DIR"
  : > "$ROOT$lib"
  /usr/bin/mount --bind "$lib" "$ROOT$lib"
  /usr/bin/mount -o remount,bind,ro "$ROOT$lib"
done
ulimit -t "$CPU_SECONDS"
ulimit -v "$ADDRESS_SPACE_KB"
ulimit -n "$NO_FILE"
ulimit -f 0
ulimit -c 0
exec /usr/sbin/chroot "$ROOT" /guard --max-old-space-size="$HEAP_MB"
