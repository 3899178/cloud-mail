#!/usr/bin/env bash
# Inspect a running service without reading its environment or mail.
set -euo pipefail
case "${1:-}" in preview|production) target=$1;; *) exit 64;; esac
mode=${2:-read-only}
[[ $# -le 2 && ( "$mode" == read-only || "$mode" == --probe ) ]] || exit 64
identify() {
  docker ps --no-trunc --filter "label=com.docker.compose.project=cloud-mail-$target" \
    --filter label=com.docker.compose.service=mail-sync --format '{{.ID}}'
}
id=$(identify) || exit 2
[[ "$id" =~ ^[0-9a-f]{64}$ ]] || exit 2
fields='{{.Image}} {{.State.StartedAt}} {{.State.Health.Status}} {{.RestartCount}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}'
before=$(docker inspect --format "$fields" "$id") || exit 2
read -r image started health restarts memory combined <<<"$before"
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ && "$health" == healthy ]] || exit 2
files=(/sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/memory.swap.current)
sample() {
  local result
  result=$(docker exec "$id" cat "${files[@]}") || return 2
  [[ "$result" =~ ^(max|[0-9]+)$'\n'(max|[0-9]+)$'\n'[0-9]+$ ]] || return 2
  printf '%s' "$result"
}
expected=$'335544320\n0\n0'
initial=$(sample)
printf 'target=%s health=%s restarts=%s requested=%s combined=%s\n' "$target" "$health" "$restarts" "$memory" "$combined"
printf 'initial memory.max swap.max swap.current = %s\n' "${initial//$'\n'/ }"
if [[ "$mode" == --probe ]]; then
  probe=$(docker run --pull never --rm --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 10001:10001 --pids-limit 8 --cpus 0.1 \
    --memory 335544320 --memory-swap 335544320 --entrypoint /bin/cat "$image" "${files[@]}") || exit 2
  if [[ "$probe" == "$expected" ]]; then echo NEW_CONTAINER_LIMIT_OK; else echo NEW_CONTAINER_LIMIT_UNVERIFIED; exit 2; fi
fi
final=$(sample)
after_id=$(identify) || exit 2
[[ "$after_id" == "$id" ]] || exit 2
after=$(docker inspect --format "$fields" "$id") || exit 2
[[ "$after" == "$before" ]] || exit 2
printf 'final memory.max swap.max swap.current = %s\n' "${final//$'\n'/ }"
if [[ "$memory" != 335544320 || "$combined" != 335544320 || "$initial" != "$expected" || "$final" != "$expected" ]]; then
  echo RUNNING_SERVICE_LIMIT_MISMATCH
  exit 1
fi
echo RUNNING_SERVICE_LIMIT_OK
