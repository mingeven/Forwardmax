#!/usr/bin/env bash
# ForwardMax managed maintenance CLI
set -euo pipefail
umask 077

fail() { printf 'ForwardMax ‒ %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'USAGE'
sudo forwardmax install [--version TAG] [--checksum SHA256] DOMAIN BIND_IPV4 ADMIN_IPV4 [--mode shared --port 9810] [--prepare-restore]
sudo forwardmax upgrade [--version TAG] [--checksum SHA256]
forwardmax check [--version TAG] [--checksum SHA256]
sudo forwardmax preflight [DOMAIN BIND_IPV4 ADMIN_IPV4] [--mode shared --port 9810]
sudo forwardmax status | logs | restart | open | help
sudo forwardmax backup [--handover]
sudo forwardmax restore BACKUP_ID SHA256_OF_SHA256SUMS --source-offline
sudo forwardmax activate
sudo forwardmax rollback BACKUP_ID
sudo forwardmax cleanup [--apply]
sudo forwardmax uninstall [--proxy-detached]

默认读取 ForwardMax 正式发布，候选版必须明确指定完整标签。--checksum 可再固定 SHA256SUMS 本身的 SHA-256。
域名应直接解析到绑定 IPv4。首次仅允许管理员浏览器的出口 IPv4。完成初始化后，保留限制无需操作。
如需向公网 IPv4 开放登录页，请先确认管理员密码及账号安全，再执行 sudo forwardmax open。
backup 会短暂停止主控。--handover 备份后保留停机状态。禁止两个主控同时管理同一批节点。
cleanup 默认只列清理范围，确认后再加 --apply。uninstall 保留数据、配置和证书。
USAGE
}

action=${1:-help}
case "$action" in
  help|-h|--help) usage; exit 0 ;;
  check) ;;
  install|upgrade|status|preflight|logs|restart|open|backup|restore|activate|rollback|cleanup|uninstall)
    (( EUID == 0 )) || fail '请使用 sudo。' ;;
  *) usage >&2; exit 2 ;;
esac
shift
[[ -n "${payload:-}" ]] || fail '请使用 Release 的 forwardmax.sh 或运行 bash scripts/build-forwardmax-ops.sh 生成完整入口。'
python3 -I -c 'import sqlite3,tarfile' 2>/dev/null || fail '请从已配置且签名有效的系统源安装 python3（含 sqlite3）。'

cli=/usr/local/sbin/forwardmax
home=/opt/forwardmax-ops
installer=/opt/forwardmax-lab
if [[ "$action" == check || "$action" == preflight ]]; then
  work=$(mktemp -d)
else
  if [[ ! -e "$home" ]]; then install -d -m700 "$home"; fi
  [[ ! -L "$home" && -d "$home" && $(stat -c %u:%a "$home") == 0:700 ]] || fail '维护目录必须由 root 独占。'
  exec 8>"$home/.lock"
  flock -n 8 || fail '其他维护操作正在运行。'
  work=$(mktemp -d "$home/.work.XXXXXXXX")
fi
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT TERM HUP
printf '%s' "$payload" | base64 -d | tar -xzf - -C "$work"
unset payload
tools="$work/scripts"
export FORWARDMAX_SAVE_ROLLBACK_IMAGE=1 FORWARDMAX_VERIFY_PUBLIC_HTTPS=1
case "$action" in
  check|upgrade|install)
    tag= pin=
    while (( $# )); do
      case "$1" in
        --version) [[ -n "${2:-}" && -z "$tag" ]] || fail '需要指定一个版本标签。'; tag=$2; shift 2 ;;
        --checksum) [[ -n "${2:-}" && -z "$pin" ]] || fail '需要指定一个 SHA256SUMS 摘要。'; pin=$2; shift 2 ;;
        *) break ;;
      esac
    done
    if [[ "$action" == install ]]; then
      (( $# >= 3 )) || fail '请提供主控域名、本机绑定 IPv4 和管理员浏览器的出口 IPv4。'
    else
      (( $# == 0 )) || fail '参数无效，请查看 forwardmax help。'
    fi
    if [[ "$action" == upgrade ]]; then
      [[ -f "$installer/lab.env" ]] || fail '未找到 /opt/forwardmax-lab 实例，无法升级。'
    fi
    python3 -I "$tools/lib/forwardmax-release.py" "$work" "$tag" "$pin"
    read -r channel checksum < "$work/review"
    flags=()
    if [[ "$channel" == test ]]; then flags+=(--candidate); fi
    if [[ "$action" != check ]]; then
      if [[ -e "$cli" || -L "$cli" ]]; then
        [[ -f "$cli" && ! -L "$cli" && $(sed -n '2p' "$cli") == '# ForwardMax managed maintenance CLI' ]] ||
          fail "已有其他程序使用 $cli，已停止。"
      fi
      # Retain diagnostics and rollback even if Docker or ACME fails during first setup.
      install -m700 -- "${BASH_SOURCE[0]}" "$home/.bootstrap"
      mv -fT -- "$home/.bootstrap" "$cli"
    fi
    bash "$tools/forwardmax-delivery.sh" "${flags[@]}" "$action" "$work" "$checksum" "$@"
    ;;
  cleanup)
    [[ $# == 0 || ( $# == 1 && $1 == --apply ) ]] || fail '用法 sudo forwardmax cleanup [--apply]'
    if [[ -d "$installer" ]]; then
      [[ ! -L "$installer" && $(stat -c %u:%a "$installer") == 0:700 && ! -L "$installer/.lock" ]] ||
        fail '实例目录或锁不安全。'
      exec 9>"$installer/.lock"
      flock -n 9 || fail '实例正在维护。'
    fi
    python3 -I "$tools/lib/forwardmax-cleanup.py" "$work" "$@"

    ;;
  *) bash "$tools/install-forwardmax-lab.sh" "$action" "$@" ;;
esac
