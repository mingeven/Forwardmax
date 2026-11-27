#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
installer="$repo/scripts/install-forwardmax-lab.sh"

# Simulate only the host inputs. Run the real CLI and readiness logic.
source() {
  if [[ "$1" == /etc/os-release ]]; then
    ID="${TEST_OS:-ubuntu}"
    VERSION_ID="${TEST_OS_VERSION:-20.04}"
    PRETTY_NAME="$ID $VERSION_ID test fixture"
  else
    builtin source "$@"
  fi
}

uname() {
  case "$1" in
    -m) printf '%s\n' "${TEST_ARCH:-aarch64}" ;;
    -r) printf '%s\n' "${TEST_KERNEL:-5.4.0}" ;;
    *) command uname "$@" ;;
  esac
}

awk() {
  if [[ "${*: -1}" == /proc/meminfo ]]; then
    printf 'MemTotal: %s kB\nMemAvailable: %s kB\n' "${TEST_RAM:-882000}" "${TEST_AVAILABLE:-380000}" |
      command awk "${@:1:$#-1}"
  else
    command awk "$@"
  fi
}

ps() { printf 'systemd\n'; }
df() { printf 'Filesystem Blocks Used Available Capacity Mounted\nfixture 10000000 0 %s 0%% /\n' "${TEST_DISK:-5000000}"; }
dpkg-query() { return 0; }
apt-cache() { printf '  Candidate: (none)\n'; }
apt-config() { return 0; }
systemctl() {
  [[ "$1" == is-active ]] || exit 99
  return 1
}
ss() {
  if [[ "$*" == *'sport = :80 '* || "$*" == *'sport = :80 )'* || "$*" == *'sport = :443 )'* ]]; then
    printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n'
  fi
}
curl() { printf 401; }
ip() { return 0; }
docker() {
  shift 2
  case "$*" in
    'version --format {{.Client.Version}}'|'version --format {{.Server.Version}}') printf '%s\n' "${TEST_ENGINE:-24.0.0}" ;;
    'compose version --short') printf '%s\n' "${TEST_COMPOSE:-2.20.0}" ;;
    'info --format {{json .SecurityOptions}}') printf '%s\n' "${TEST_SECURITY:-[]}" ;;
  esac
}

export -f source uname awk ps df dpkg-query apt-cache apt-config systemctl ss curl ip docker

preflight() {
  bash "$installer" preflight --mode shared --port 9810 "$@" 2>&1
}

assert_blocked() {
  local expected="$1" output
  if output="$(preflight --accept-test-risk)"; then
    printf 'Expected technical block: %s\n%s\n' "$expected" "$output" >&2
    return 1
  fi
  grep -Fq -- "$expected" <<< "$output"
}

output="$(FORWARDMAX_LEGACY_MAINTENANCE=0 preflight)"
grep -Fq 'Ubuntu 20.04 standard security maintenance has ended' <<< "$output"
grep -Fq 'Low memory for lab use' <<< "$output"
grep -Fq 'TCP 80: occupied' <<< "$output"
grep -Fq 'Deployment mode: shared' <<< "$output"

output="$(preflight --accept-test-risk)"
grep -Fq 'Test-environment risk acknowledged' <<< "$output"
grep -Fq 'Check actual Ubuntu Pro/ESM coverage before production use' <<< "$output"
grep -Fq 'Low memory for lab use' <<< "$output"

output="$(TEST_OS=debian TEST_OS_VERSION=11 preflight)"
grep -Fq 'Debian 11 free LTS has ended' <<< "$output"

output="$(TEST_OS_VERSION=22.04 TEST_RAM=4194304 preflight)"
grep -Fq 'Low memory for lab use' <<< "$output"
output="$(TEST_OS_VERSION=22.04 TEST_RAM=4194304 TEST_AVAILABLE=2097152 preflight)"
if grep -Fq 'Low memory for lab use' <<< "$output"; then
  printf 'Unexpected memory warning with sufficient available memory.\n' >&2
  exit 1
fi

TEST_ENGINE=20.10.0 assert_blocked 'Engine >=24.0 and Compose >=2.20'
TEST_COMPOSE=1.29.0 assert_blocked 'Engine >=24.0 and Compose >=2.20'
TEST_KERNEL=4.19.0 assert_blocked 'Linux kernel 5.4 or later'
TEST_ARCH=armv7l assert_blocked 'requires x86_64/aarch64'
TEST_DISK=3000000 assert_blocked '3 GiB free'
TEST_SECURITY='["name=rootless"]' assert_blocked 'requires the rootful local Docker service'

printf 'Lab maintenance, memory and readiness checks passed.\n'
