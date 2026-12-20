#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
docker() {
  local id
  if [[ $caseName == "failure-$1" ]]; then return 1; fi
  printf -v id '%064d' 1
  case "$1" in
    ps) printf '%s\n' "$id"; if [[ $caseName == duplicate ]]; then echo "$id"; fi ;;
    inspect)
      if [[ $caseName == config ]]; then echo "sha256:$id start healthy 0 335544320 671088640"
      else echo "sha256:$id start healthy 0 335544320 335544320"; fi ;;
    exec)
      case "$caseName" in
        unlimited) printf '335544320\nmax\n86609920\n';;
        residual) printf '335544320\n0\n86609920\n';;
        malformed) printf '335544320\n0\n';;
        *) printf '335544320\n0\n0\n';;
      esac ;;
    run)
      [[ $probe == yes && "$*" == *'--network none --read-only'* && "$*" == *'--entrypoint /bin/cat'* && "$*" != *'--volume'* ]] || return 89
      if [[ $caseName == probe-drift ]]; then printf '335544320\nmax\n0\n'
      else printf '335544320\n0\n0\n'; fi ;;
    *) return 90 ;;
  esac
}
export -f docker
check() {
  export caseName=$1 probe=$2
  local expected=$3 actual=0 output
  shift 3
  output=$(bash deploy/check-host-swap.sh "$@") || actual=$?
  [[ $actual == "$expected" ]] || { echo "unexpected $caseName $actual"; exit 1; }
  if [[ $probe == yes && $expected != 2 ]]; then [[ "$output" == *NEW_CONTAINER_LIMIT_OK* ]]; fi
  if [[ $expected == 1 ]]; then [[ "$output" == *RUNNING_SERVICE_LIMIT_MISMATCH* ]]; fi
  if [[ $expected != 0 ]]; then [[ "$output" != *RUNNING_SERVICE_LIMIT_OK* ]]; fi
  echo "passed $caseName $probe exit=$actual"
}
check unlimited no 1 preview
check unlimited yes 1 preview --probe
check residual no 1 preview
check healthy yes 0 production --probe
check malformed no 2 preview
check duplicate no 2 preview
check invalid no 64 other
check config no 1 preview
check failure-ps no 2 preview
check failure-inspect no 2 preview
check failure-exec no 2 preview
check failure-run yes 2 preview --probe
check probe-drift yes 2 preview --probe
check healthy no 0 preview
