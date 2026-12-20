#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
docker() {
  local id
  printf -v id '%064d' 1
  case "$1" in
    ps) printf '%s\n' "$id"; if [[ $caseName == duplicate ]]; then echo "$id"; fi ;;
    inspect) echo "sha256:$id start healthy 0 335544320 335544320" ;;
    exec)
      case "$caseName" in
        unlimited) printf '335544320\nmax\n86609920\n';;
        residual) printf '335544320\n0\n86609920\n';;
        malformed) printf '335544320\n0\n';;
        *) printf '335544320\n0\n0\n';;
      esac ;;
    run)
      [[ $probe == yes && "$*" == *'--network none --read-only'* && "$*" == *'--entrypoint /bin/cat'* && "$*" != *'--volume'* ]] || return 89
      printf '335544320\n0\n0\n' ;;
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
  if [[ $probe == yes ]]; then [[ "$output" == *NEW_CONTAINER_LIMIT_OK* ]]; fi
  echo "passed $caseName $probe exit=$actual"
}
check unlimited no 1 preview
check unlimited yes 1 preview --probe
check residual no 1 preview
check healthy yes 0 production --probe
check malformed no 2 preview
check duplicate no 2 preview
check invalid no 64 other
