#!/usr/bin/env bash
# Host checks shared between read-only preflight and lab install.
lab_min_engine=24.0
lab_min_compose=2.20

lab_version_at_least() {
  local version="${1#v}" minimum="$2"
  version="${version##*:}"
  [[ "$version" =~ ^[0-9]+\.[0-9]+ ]] || return 1
  version="${BASH_REMATCH[0]}"
  [[ "$(printf '%s\n' "$version" "$minimum" | sort -V | head -n 1)" == "$minimum" ]]
}

lab_platform_policy() {
  case "$1:$2" in
    ubuntu:22.04|ubuntu:24.04|debian:12|debian:13) printf 'standard\n' ;;
    ubuntu:20.04|debian:11) printf 'legacy\n' ;;
    *) printf 'unsupported\n' ;;
  esac
}

lab_apt_candidate() {
  LC_ALL=C apt-cache policy "$1" 2>/dev/null |
    awk '$1 == "Candidate:" && $2 != "(none)" { print $2; exit }'
}

lab_apt_compose_package() {
  local package version
  for package in docker-compose-v2 docker-compose-plugin docker-compose; do
    version="$(lab_apt_candidate "$package")"
    if lab_version_at_least "$version" "$lab_min_compose"; then
      printf '%s\n' "$package"
      return
    fi
  done
  return 1
}

lab_apt_has_insecure_settings() {
  local apt_auth_file
  if apt-config dump 2>/dev/null | awk '
    {
      key = tolower($1); value = tolower($2);
      if (key ~ /(^|::)(verifypeer|verify-peer|verifyhost|verify-host)(::|$)/ && value ~ /^"(false|no|0)"/) unsafe = 1;
      if (key ~ /(^|::)(allowinsecure|allowinsecurerepositories|allowdowngradetoinsecurerepositories|allowunauthenticated)(::|$)/ && value ~ /^"(true|yes|1)"/) unsafe = 1;
    }
    END { exit !unsafe }
  '; then
    return 0
  fi
  for apt_auth_file in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [[ -f "$apt_auth_file" && -r "$apt_auth_file" ]] || continue
    if awk '
      /^[[:space:]]*#/ { next }
      {
        line = tolower($0);
        if (line ~ /\[(.*[[:space:]])?(trusted|allow-insecure|allow-weak)([[:space:]]*)=[[:space:]]*(yes|true|1)([[:space:]]|\])/ ||
          line ~ /^[[:space:]]*(trusted|allow-insecure|allow-weak):[[:space:]]*(yes|true|1)([[:space:]]|$)/) unsafe = 1;
      }
      END { exit !unsafe }
    ' "$apt_auth_file"; then
      return 0
    fi
  done
  return 1
}

lab_host_report() {
  local ID= VERSION_ID= PRETTY_NAME=
  local host_memory host_memory_available
  if [[ -r /etc/os-release ]]; then
    # This file is root-owned system metadata on the supported distributions.
    source /etc/os-release
  fi
  host_policy="$(lab_platform_policy "$ID" "$VERSION_ID")"
  host_arch="$(uname -m)"
  host_kernel="$(uname -r)"
  host_libc="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
  host_init="$(ps -p 1 -o comm= 2>/dev/null || true)"
  host_virtualization=unknown
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    host_virtualization="$(systemd-detect-virt 2>/dev/null || true)"
  fi
  read -r host_memory host_memory_available < <(
    awk '$1 == "MemTotal:" { total = $2 } $1 == "MemAvailable:" { available = $2 }
      END { print total + 0, available + 0 }' /proc/meminfo
  )
  host_free="$(df -Pk /opt | awk 'NR==2 {print $4}')"
  local docker_storage=''
  engine_bin="$(command -v docker || true)"
  engine_client=''
  engine_server=''
  compose_release=''
  rootless_engine=no
  local engine_packages
  engine_packages="$(dpkg-query -W -f='${db:Status-Abbrev} ${binary:Package}=${Version}\n' \
    docker.io docker-ce docker-ce-cli docker-compose-v2 docker-compose-plugin docker-compose podman-docker 2>/dev/null |
    awk '$1 == "ii" { print $2 }' || true)"
  if [[ -n "$engine_bin" ]]; then
    engine_client="$("${docker_cli[@]}" version --format '{{.Client.Version}}' 2>/dev/null || true)"
    engine_server="$("${docker_cli[@]}" version --format '{{.Server.Version}}' 2>/dev/null || true)"
    compose_release="$("${docker_cli[@]}" compose version --short 2>/dev/null || true)"
    local engine_security docker_path
    engine_security="$("${docker_cli[@]}" info --format '{{json .SecurityOptions}}' 2>/dev/null || true)"
    if [[ "$engine_security" == *rootless* ]]; then rootless_engine=yes; fi
    docker_path="$("${docker_cli[@]}" info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
    if [[ -n "$docker_path" && -d "$docker_path" ]]; then
      docker_storage="$(df -Pk "$docker_path" | awk 'NR==2 {print $4}')"
    fi
  fi
  requires_engine=no
  if [[ -z "$engine_bin" && -z "$engine_packages" ]]; then requires_engine=yes; fi

  printf 'OS: %s | support policy: %s\n' "${PRETTY_NAME:-unknown}" "$host_policy"
  local cpu_features=unknown
  case "$host_arch" in
    x86_64)
      if grep -Eq '^flags[[:space:]]*:.*[[:space:]]sse2([[:space:]]|$)' /proc/cpuinfo; then
        cpu_features='SSE2 exposed'
      elif grep -Eq '^flags[[:space:]]*:' /proc/cpuinfo; then
        cpu_features='SSE2 missing'
      fi
      ;;
    aarch64)
      cpu_features='AArch64 baseline'
      if grep -Eq '^Features[[:space:]]*:.*[[:space:]]asimd([[:space:]]|$)' /proc/cpuinfo; then
        cpu_features='AArch64 baseline, ASIMD exposed'
      fi
      ;;
  esac
  printf 'Architecture: %s (%s) | kernel: %s | libc: %s\n' "$host_arch" "$cpu_features" "$host_kernel" "${host_libc:-unknown}"
  printf 'PID 1: %s | virtualization: %s\n' "${host_init:-unknown}" "$host_virtualization"
  printf 'Resources: %s CPU(s), %s MiB RAM (%s MiB available), %s MiB free on /opt\n' \
    "$(nproc)" "$((host_memory / 1024))" "$((host_memory_available / 1024))" "$((host_free / 1024))"
  if (( host_memory < 2 * 1024 * 1024 || host_memory_available < 512 * 1024 )); then
    printf '[WARN] Low memory for lab use. Keep test load light and monitor memory available to other services.\n' >&2
  fi
  if [[ -n "$docker_storage" ]]; then
    printf 'Docker data filesystem: %s MiB free\n' "$((docker_storage / 1024))"
  fi
  printf 'Docker client: %s | local Docker server: %s | Compose: %s | rootless: %s\n' \
    "${engine_client:-unavailable}" "${engine_server:-unavailable}" "${compose_release:-unavailable}" "$rootless_engine"
  if [[ -n "$engine_packages" ]]; then
    printf 'Installed Docker-related packages: %s\n' "${engine_packages//$'\n'/, }"
  fi
  local candidate_engine candidate_compose
  candidate_engine="$(lab_apt_candidate docker.io)"
  candidate_compose="$(lab_apt_compose_package || true)"
  printf 'Current APT candidates: docker.io=%s | compatible Compose package: %s\n' \
    "${candidate_engine:-not indexed}" "${candidate_compose:-not indexed}"
  local firewall_command firewall_version service
  for firewall_command in nft iptables; do
    if command -v "$firewall_command" >/dev/null 2>&1; then
      firewall_version="$("$firewall_command" --version 2>/dev/null || true)"
      printf 'Firewall tooling: %s\n' "${firewall_version:-$firewall_command}"
    fi
  done
  if command -v systemctl >/dev/null 2>&1; then
    for service in ufw nftables firewalld; do
      if systemctl is-active --quiet "$service" 2>/dev/null; then
        printf 'Active firewall service: %s\n' "$service"
      fi
    done
  fi
  if command -v ip >/dev/null 2>&1; then
    if ip -4 route get 1.1.1.1 >/dev/null 2>&1; then
      printf 'IPv4 routing: outbound route found\n'
    else
      printf 'IPv4 routing: outbound route absent\n'
    fi
  else
    printf 'IPv4 routing: iproute2 is not installed\n'
  fi
  if command -v curl >/dev/null 2>&1; then
    local registry_code
    registry_code="$(curl -q --ipv4 --noproxy '*' --connect-timeout 3 --max-time 5 --silent \
      --output /dev/null --write-out '%{http_code}' https://ghcr.io/v2/ || true)"
    local github_code
    github_code="$(curl -q -4s --connect-timeout 3 --max-time 5 --output /dev/null --write-out '%{http_code}' \
      https://github.com/mingeven/Forwardmax/releases || true)"
    printf 'IPv4 HTTPS to GitHub releases: HTTP %s\n' "${github_code:-unreachable}"
    case "$registry_code" in
      200|401) printf 'IPv4 HTTPS to GHCR: TLS verified, HTTP %s\n' "$registry_code" ;;
      *) printf 'IPv4 HTTPS to GHCR: direct HTTPS check did not succeed (%s). Docker may use its configured proxy.\n' "${registry_code:-unreachable}" ;;
    esac
  else
    printf 'IPv4 HTTPS to GHCR: curl is not installed\n'
  fi

  local blocked=0
  if [[ "$host_policy" == legacy ]]; then
    case "$ID" in
      ubuntu) printf '[WARN] Ubuntu 20.04 standard security maintenance has ended. Check actual Ubuntu Pro/ESM coverage before production use.\n' >&2 ;;
      debian) printf '[WARN] Debian 11 free LTS has ended. Check actual extended security coverage before production use.\n' >&2 ;;
    esac
  fi
  if [[ "${accept_test_risk:-no}" == yes ]]; then
    printf '[NOTICE] Test-environment risk acknowledged. All technical checks still apply.\n'
  fi
  if [[ "$host_policy" == unsupported ]]; then
    printf '[BLOCKED] Lab OS targets: Ubuntu 20.04/22.04/24.04 and Debian 11/12/13.\n' >&2
    blocked=1
  fi
  if [[ ! "$host_arch" =~ ^(x86_64|aarch64)$ ]] || ! lab_version_at_least "$host_kernel" 5.4; then
    printf '[BLOCKED] The lab requires x86_64/aarch64 and Linux kernel 5.4 or later.\n' >&2
    blocked=1
  fi
  if [[ "$cpu_features" == 'SSE2 missing' ]]; then
    printf '[BLOCKED] The x86_64 CPU flags do not include SSE2.\n' >&2
    blocked=1
  fi
  if [[ "$host_init" != systemd ]]; then
    printf '[BLOCKED] This VPS installer requires systemd as PID 1.\n' >&2
    blocked=1
  fi
  if (( host_free < 3145728 )) || [[ -n "$docker_storage" && "$docker_storage" -lt 3145728 ]]; then
    printf '[BLOCKED] The lab needs 3 GiB free on both /opt and the Docker data filesystem.\n' >&2
    blocked=1
  fi
  if [[ "$requires_engine" == no ]]; then
    if ! lab_version_at_least "$engine_client" "$lab_min_engine" ||
      ! lab_version_at_least "$compose_release" "$lab_min_compose" ||
      { [[ -n "$engine_server" ]] && ! lab_version_at_least "$engine_server" "$lab_min_engine"; }; then
      printf '[BLOCKED] Existing Docker is retained. Required: Engine >=%s and Compose >=%s from trusted sources.\n' \
        "$lab_min_engine" "$lab_min_compose" >&2
      blocked=1
    fi
    if [[ "$rootless_engine" == yes ]]; then
      printf '[BLOCKED] The lab requires the rootful local Docker service so its IPv4 listeners and boot policy are predictable.\n' >&2
      blocked=1
    fi
  else
    printf 'Docker provisioning: existing trusted APT sources only, with Engine >=%s and Compose >=%s. Candidate compatibility is checked after index refresh.\n' \
      "$lab_min_engine" "$lab_min_compose"
  fi
  if lab_apt_has_insecure_settings; then
    printf '[NOTICE] APT signature or HTTPS checks appear disabled. Installer package installation is blocked until those settings are corrected.\n' >&2
  fi
  return "$blocked"
}

lab_install_dependencies() {
  local dependencies=() dependency compose_package simulation
  for dependency in curl dig ip ss; do
    command -v "$dependency" >/dev/null && continue
    case "$dependency" in
      curl) dependencies+=(curl ca-certificates) ;;
      dig) dependencies+=(dnsutils) ;;
      ip|ss) [[ " ${dependencies[*]} " == *" iproute2 "* ]] || dependencies+=(iproute2) ;;
    esac
  done
  if ! python3 -I -c 'import sqlite3' >/dev/null 2>&1; then dependencies+=(python3); fi
  if [[ "$requires_engine" == yes || ${#dependencies[@]} -ne 0 ]]; then
    lab_apt_has_insecure_settings && fail "Enable APT signature and HTTPS verification before installing packages."
    apt-get -o Acquire::ForceIPv4=true update
    if [[ "$requires_engine" == yes ]]; then
      lab_version_at_least "$(lab_apt_candidate docker.io)" "$lab_min_engine" ||
        fail "Existing APT sources lack Docker Engine >=$lab_min_engine. Install a maintained Docker/Compose using your approved source."
      compose_package="$(lab_apt_compose_package)" ||
        fail "Existing APT sources lack compatible Compose >=$lab_min_compose. Install it using your approved source."
      dependencies+=(docker.io "$compose_package")
    else
      simulation="$(LC_ALL=C apt-get -s --no-remove install "${dependencies[@]}")" ||
        fail "APT cannot install the lab utilities without removing existing packages."
      if grep -Eq '^Inst (docker[^ ]*|containerd[^ ]*|runc|podman[^ ]*)(:[^ ]+)? ' <<< "$simulation"; then
        fail "Installing lab utilities would change the existing container engine packages. Resolve those changes separately."
      fi
    fi
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::ForceIPv4=true install -y --no-remove "${dependencies[@]}"
  fi

  python3 -I -c 'import sqlite3' || fail "Python 3 with SQLite support is required for safe backups."
  # Starting or enabling a system unit is confined to the explicit install command.
  if ! engine_ready || ! systemctl is-enabled --quiet docker.service; then
    systemctl enable --now docker.service
  fi
  engine_ready || fail "Rootful Docker Engine >=$lab_min_engine and Compose >=$lab_min_compose are required."
}
