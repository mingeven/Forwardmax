#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

if [[ ${1:-} == --help || $# == 0 ]]; then
  printf '%s\n' 'Usage: qualify-forwardmax.sh preflight' \
    '       sudo qualify-forwardmax.sh start --dedicated-test-host RUN_DIR IMAGE.tar ARCHIVE_SHA IMAGE_SOURCE SOURCE_TREE_COMMIT VERSION' \
    '       qualify-forwardmax.sh status RUN_DIR' \
    '       qualify-forwardmax.sh report RUN_DIR'
  exit 0
fi

verify_preflight() {
  local tool driver security active
  [[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'The long-run fixture requires native Linux AMD64.'
  for tool in docker ip tc unshare node python3 git sudo timeout flock systemctl systemd-run systemd-escape sha256sum; do
    command -v "$tool" >/dev/null || fail "Missing tool: $tool"
  done
  [[ $(node -p 'process.versions.node.split(".")[0]') == 22 ]] || fail 'Node.js 22 is required.'
  python3 -c 'import sys; assert sys.version_info >= (3, 9)' || fail 'Python 3.9 or later is required.'
  systemctl show --property=Version --value >/dev/null || fail 'A running systemd system manager is required.'
  [[ $(nproc) -ge 2 ]] || fail 'At least two logical CPUs must be available.'
  [[ $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) -ge 1572864 ]] ||
    fail 'At least 1.5 GiB available RAM is required to reserve room for the load generator and host.'
  [[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs && -w /sys/fs/cgroup ]] ||
    fail 'A writable cgroup v2 hierarchy is required for the system manager.'
  [[ $(docker context show) == default && -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] ||
    fail 'Use the local default Docker context.'
  driver=$(docker info --format '{{.CgroupDriver}} {{.CgroupVersion}} {{.Architecture}}')
  security=$(docker info --format '{{json .SecurityOptions}}')
  [[ "$driver" =~ ^(systemd|cgroupfs)\ 2\ (x86_64|amd64)$ && "$security" != *rootless* ]] ||
    fail 'Rootful native AMD64 Docker with an active cgroup v2 driver is required.'
  active=$(docker ps -q)
  [[ -z "$active" ]] || fail 'Docker has running containers. Use a dedicated test runner.'
  ip -4 -j route show table all | python3 -c '
import ipaddress, json, sys
fixtures = [ipaddress.ip_network(subnet) for subnet in ("198.18.93.0/24", "198.18.94.0/24")]
for route in json.load(sys.stdin):
    destination = route.get("dst", "default")
    if destination not in ("default", "0.0.0.0/0"):
        if any(ipaddress.ip_network(destination, strict=False).overlaps(fixture) for fixture in fixtures):
            sys.exit("Existing IPv4 route overlaps a fixture subnet: " + destination)
' || fail 'Use a dedicated host with free fixture subnets.'
  if (( EUID == 0 )); then
    local probe
    probe="forwardmax-preflight-$BASHPID"
    systemd-run --quiet --wait --collect --unit="$probe" --property=CPUQuota=200% \
      --property=MemoryMax=1073741824 --property=MemorySwapMax=0 /bin/bash -ec '
        cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
        read -r quota period < "$cg/cpu.max"
        (( quota == 2 * period ))
        [[ $(cat "$cg/memory.max") == 1073741824 && $(cat "$cg/memory.swap.max") == 0 ]]
      ' || fail 'Systemd did not apply CPU, memory and Swap limits.'
    unshare -n /bin/bash -ec '
      ip link set lo up
      tc qdisc add dev lo root handle 1: prio
      tc qdisc add dev lo parent 1:3 handle 30: netem delay 10ms
      tc filter add dev lo parent 1: protocol ip pref 1 u32 match ip dst 127.0.0.1/32 flowid 1:3
    ' || fail 'Isolated network namespaces and kernel netem/prio/u32 support are required.'
  else
    fail 'Run preflight with sudo to verify cgroup and netem support.'
  fi
  printf '%s\n' 'Preflight passed. Review running host services before authorizing this dedicated runner.'
}

verify_start() {
  local run archive digest revision fixture version checkout script_dir image unit
  (( $# == 7 )) && [[ "$1" == --dedicated-test-host ]] || fail 'Explicit dedicated test-host confirmation and all artifact pins are required.'
  (( EUID == 0 )) || fail 'Run start with sudo.'
  run=$(realpath -m -- "$2")
  archive=$(realpath -e -- "$3")
  digest=$4
  revision=$5
  fixture=$6
  version=$7
  [[ "$digest" =~ ^[a-f0-9]{64}$ && "$revision" =~ ^[a-f0-9]{40}$ &&
     "$fixture" =~ ^[a-f0-9]{40}$ && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    fail 'Expected SHA-256, two full Git SHAs and a numeric version.'
  [[ -f "$archive" && -d $(dirname -- "$run") && ! -e "$run" ]] || fail 'Use an existing archive and a new run directory.'
  script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  checkout=$(realpath "$script_dir/..")
  local -a git_command=(git -c "safe.directory=$checkout" -C "$checkout")
  [[ $("${git_command[@]}" rev-parse --verify HEAD) == "$fixture" ]] || fail 'The checkout must be at the inspected fixture commit.'
  "${git_command[@]}" merge-base --is-ancestor "$revision" "$fixture" || fail 'Image source must be an ancestor of the fixture source.'
  "${git_command[@]}" diff --exit-code "$revision" "$fixture" -- \
    agent forwardx-fxp forwardx-runtime server shared client Dockerfile .dockerignore pnpm-lock.yaml package.json patches drizzle \
    scripts/build-agent-release.sh scripts/build-runtime.sh scripts/fetch-runtime.sh >/dev/null ||
    fail 'Fixture and image production sources differ.'
  verify_preflight
  local free bytes
  free=$(df -B1 --output=avail "$(dirname -- "$run")" | tail -n 1)
  bytes=$(stat -c %s "$archive")
  (( free >= bytes + 1073741824 )) || fail 'Run volume needs space for the private archive copy and evidence.'
  local docker_root
  docker_root=$(docker info --format '{{.DockerRootDir}}')
  free=$(df -B1 --output=avail "$docker_root" | tail -n 1)
  (( free >= 3 * bytes + 2147483648 )) || fail 'Insufficient Docker storage space for image import and acceptance data.'
  mkdir -m 700 -- "$run"
  # Validate a private copy before Docker can interpret it.
  cp -- "$archive" "$run/image.tar"
  printf '%s  image.tar\n' "$digest" > "$run/image.sha256"
  (cd -- "$run" && sha256sum --check --strict image.sha256)
  mkdir -- "$run/source"
  "${git_command[@]}" archive "$fixture" scripts | tar -x -C "$run/source"
  docker load --input "$run/image.tar" | tee "$run/image-load.log"
  grep -Fxq 'Loaded image: forwardmax:ci' "$run/image-load.log" || fail 'The archive did not supply the verified CI tag.'
  rm -- "$run/image.tar"
  image=$(docker image inspect --format '{{.Id}}' forwardmax:ci)
  [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}' "$image") == "linux/amd64 $revision $version" ]] ||
    fail 'Image source, version or platform does not match the pins.'
  printf '%s\n' "$fixture" > "$run/fixture-source.txt"
  unit=$(systemd-escape --template=forwardmax-qualification@.service "$run")
  printf '%s\n' "$unit" > "$run/unit.txt"
  printf '%s\n' "$image" "$revision" "$version" > "$run/image-identity.txt"
  systemd-run --quiet --unit="$unit" --working-directory="$run" --property=RuntimeMaxSec=43m \
    /bin/bash "$run/source/scripts/qualify-forwardmax.sh" _run "$run" "$(command -v node)"
  printf 'Started %s\nEvidence directory %s\n' "$unit" "$run"
}

case "$1" in
  preflight) (( $# == 1 )) || exit 2; verify_preflight ;;
  start) shift; verify_start "$@" ;;
  status)
    (( $# == 2 )) || exit 2
    systemctl status --no-pager -- "$(cat -- "$2/unit.txt")"
    ;;
  report)
    (( $# == 2 )) || exit 2
    cat -- "$2/report.json"
    ;;
  _run)
    (( $# == 3 && EUID == 0 )) || exit 2
    exec 9>/run/lock/forwardmax-qualification.lock
    flock -n 9 || fail 'Another qualification is running on this host.'
    cd -- "$2"
    mapfile -t identity < image-identity.txt
    result=0
    FORWARDMAX_PHASE031_DISPOSABLE=1 FORWARDMAX_EXIT_EXECUTION_ACCEPTANCE=1 \
      FORWARDMAX_PHASE05_RESILIENCE=1 FORWARDMAX_PHASE051_STABILITY=1 FORWARDMAX_PHASE06_RELEASE=1 FORWARDMAX_QUALIFICATION_FDS=1 \
      timeout --signal=TERM --kill-after=30s 42m "$3" source/scripts/test-phase031-acceptance.mjs "${identity[0]}" "${identity[1]}" acceptance.jsonl || result=$?
    [[ -e acceptance.jsonl ]] || : > acceptance.jsonl
    printf '%s\n' "$result" > workload-exit.txt
    python3 source/scripts/qualify-forwardmax-report.py .
    sha256sum -- acceptance.jsonl report.json workload-exit.txt image.sha256 image-identity.txt fixture-source.txt image-load.log unit.txt > SHA256SUMS
    python3 -c 'import json; assert json.load(open("report.json"))["qualificationPassed"]' || exit 1
    exit "$result"
    ;;
  *) fail 'Unknown command. Use --help.' ;;
esac
