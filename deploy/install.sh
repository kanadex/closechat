#!/usr/bin/env bash
# Release assets substitute the version, sizes and platform digests before publication.
# Parse the complete body before a piped install switches stdin to the terminal.
(
set -euo pipefail
umask 077
version='@VERSION@'
node_version='@NODE@'
official='@RELEASES@'
mirror="${CLCT_MIRROR:-@MIRROR@}"
node_mirror="${CLCT_NODE_MIRROR:-@NODEMIRROR@}"
if ((EUID==0)) && [[ -n "${SUDO_USER:-}" ]]; then HOME=~root; fi
prefix="$HOME/.closechat"
custom_prefix=0
archive=''
dry=0
portable=0
upgrade=0
no_auto=0
repair=0
confirmed_slot=''
download_only=0
title='' green='' reset=''
if [[ -t 2 && -z "${NO_COLOR:-}" && "${TERM:-}" != dumb ]]; then
  title=$'\033[36m'; green=$'\033[32m'; reset=$'\033[0m'
fi
step() { printf '[%s] [CloseChat] %s%s%s\n' "$(date +%T)" "$1" "$2" "$reset" >&2; }
success() { step "$green" "$1"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
validate_url() {
  [[ "$1" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/[a-zA-Z0-9._~/-]*)?$ ]] || die '请使用 HTTPS 源地址，不附带账号或查询参数。'
}
while (($#)); do
  case "$1" in
    --archive|--prefix|--mirror|--node-mirror|--registry)
      [[ $# -gt 1 && -n "$2" ]] || die "缺少参数 $1"
      case "$1" in
        --archive) archive="$2" ;;
        --prefix) prefix="$2"; custom_prefix=1 ;;
        --mirror) mirror="$2" ;;
        --node-mirror) node_mirror="$2" ;;
        --registry) validate_url "$2"; export npm_config_registry="$2" ;;
      esac
      shift 2 ;;
    --dry-run) dry=1; shift ;;
    --download-only) download_only=1; shift ;;
    --portable) portable=1; shift ;;
    --upgrade) upgrade=1; shift ;;
    --repair) repair=1; shift ;;
    --no-auto-install) no_auto=1; shift ;;
    -h|--help) echo 'install.sh [--prefix DIR] [--archive FILE] [--mirror URL] [--node-mirror URL] [--registry URL] [--dry-run | --download-only] [--no-auto-install] [--portable] [--upgrade | --repair]'; exit ;;
    *) die "未知选项 $1" ;;
  esac
done
case "$(uname -s)" in
  Darwin) os=macos; runtime=darwin; expected='@MACOS@'; bytes='@MACOSSIZE@' ;;
  Linux) os=linux; runtime=linux; expected='@LINUX@'; bytes='@LINUXSIZE@' ;;
  *) die '请在 Linux 或 macOS 上运行。' ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) die '需要 x64 或 arm64 处理器。' ;;
esac
case "$runtime-$arch" in
  linux-x64) node_hash='@LINUXX64@' ;;
  linux-arm64) node_hash='@LINUXARM64@' ;;
  darwin-x64) node_hash='@DARWINX64@' ;;
  darwin-arm64) node_hash='@DARWINARM64@' ;;
esac
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die '请从安装站点获取对应版本的脚本。'
[[ -z "$mirror" ]] || validate_url "$mirror"
[[ -z "$node_mirror" ]] || validate_url "$node_mirror"
if ((!portable && !custom_prefix)) && [[ -s "$prefix/managed-prefix" ]]; then prefix=$(<"$prefix/managed-prefix"); fi
[[ "$prefix" = /* ]] || die '请指定安装目录的绝对路径。'
file="closechat-$version-$os.tar.gz"
url="v$version/$file"
if ((repair && upgrade)); then die '请单独选择 --upgrade 或 --repair。'; fi
if ((!dry && !download_only)) && [[ -f "$prefix/install.lock" ]]; then die '安装目录已锁定，请核对上一次安装。'; fi
if ((!dry && !download_only && !repair)) && [[ -z "$archive" && -f "$prefix/active" ]]; then
  slot=$(<"$prefix/active")
  [[ "$slot" =~ ^[a-zA-Z0-9-]+$ ]] || die '请核对安装目录中的 active 文件。'
  current="$prefix/versions/$slot"
  receipt="$current/.clct-archive-sha256"
  if [[ -f "$receipt" && "$(<"$receipt")" == "$expected" ]]; then
    [[ -f "$prefix/instance/.env" && -s "$prefix/instance/.local/secrets.env" && -s "$prefix/instance/.local/keys/server-rsa.pem" ]] || die '缺少实例配置或密钥，请从备份恢复。'
    success "已安装 CloseChat $version  $prefix"
    if ((!portable && !upgrade)) && [[ -t 2 ]]; then
      if [[ ! -t 0 ]]; then exec </dev/tty; fi
      printf '\n%s覆盖安装%s\n  保留配置、密钥和数据，重新下载程序并安装依赖。\n  切换时短暂停服，自动恢复此前运行的托管服务。\n\n' "$title" "$reset" >&2
      while :; do
        printf '  %s[Y/回车]%s 覆盖安装（保留数据）    %s[N]%s 取消  ' "$title" "$reset" "$title" "$reset" >&2
        read -r answer || exit 130
        printf '\n' >&2
        case "$answer" in
          y|Y|'') repair=1; confirmed_slot="$slot"; break ;;
          n|N) break ;;
          *) printf '  请输入 Y 或 N。\n' >&2 ;;
        esac
      done
    fi
    if ((!repair)); then
      [[ -x "$prefix/bin/clct" && -x "$prefix/bin/closechat" && -x "$current/runtime/node" && -s "$current/packages/api-server/dist/cli.js" ]] || die '启动文件缺失，请重新运行安装脚本并选择覆盖安装，或使用 --repair。'
      printf '  配置和服务保持不变。查看状态请运行\n  %q status\n' "$prefix/bin/closechat" >&2
      if ((!portable)) && { ! command -v closechat >/dev/null || ! command -v clct >/dev/null; }; then
        printf '  当前终端如需直接使用 closechat 和 clct，请运行\n  export PATH=%q:"$PATH"\n' "$prefix/bin" >&2
      fi
      exit 0
    fi
  fi
fi
# Check only tools used by this mode. Global packages always require a separate decision.
preflight() {
  local missing=() packages=() cmd answer='' apt=0
  local need_network=0
  if [[ -z "$archive" ]] || ((!download_only && !ready && !no_auto)); then need_network=1; fi
  if [[ "$os" = linux ]] && command -v apt-get >/dev/null && [[ -f /etc/debian_version ]]; then apt=1; fi
  for cmd in cat date mkdir mktemp rm; do
    if ! command -v "$cmd" >/dev/null; then missing+=("$cmd"); fi
  done
  if ! command -v sha256sum >/dev/null && ! command -v shasum >/dev/null; then missing+=('sha256sum'); fi
  if ((${#missing[@]})); then packages+=(coreutils); fi
  if ((need_network)) && ! command -v curl >/dev/null; then missing+=(curl); packages+=(curl); fi
  if ((need_network && apt)) && [[ -z "${CLCT_CA_FILE:-}${CURL_CA_BUNDLE:-}${SSL_CERT_FILE:-}" && ! -s /etc/ssl/certs/ca-certificates.crt ]]; then
    missing+=(ca-certificates); packages+=(ca-certificates)
  fi
  if ((!download_only)); then
    for cmd in tar gzip; do
      if ! command -v "$cmd" >/dev/null; then missing+=("$cmd"); packages+=("$cmd"); fi
    done
  fi
  if ((${#missing[@]})); then
    printf '  缺少基础工具  %s\n' "${missing[*]}" >&2
    local package_cmd=(dnf)
    if ((apt)); then package_cmd=(apt-get); fi
    if ((EUID!=0)); then package_cmd=(sudo "${package_cmd[@]}"); fi
    if ((apt)); then
      printf '  %s update && %s install %s\n' "${package_cmd[*]}" "${package_cmd[*]}" "${packages[*]}" >&2
      if ((!dry && !no_auto && !preflight_after_install && !portable && !download_only)) &&
          [[ -t 0 && -t 2 ]] && command -v "${package_cmd[0]}" >/dev/null; then
        printf '  安装以上系统软件包？[y/N] ' >&2
        read -r answer || answer=''
        if [[ "$answer" = y || "$answer" = Y ]]; then
          if ! "${package_cmd[@]}" update || ! "${package_cmd[@]}" install "${packages[@]}"; then
            die '系统软件包安装未完成。请按上面的命令核对软件源和权限，再运行安装脚本。'
          fi
          builtin hash -r
          preflight_after_install=1
          return
        fi
      fi
    elif [[ "$os" = macos ]]; then
      printf '  请恢复系统工具，或在已有 Homebrew 的环境中安装缺失的 curl、gnu-tar、gzip、coreutils。\n' >&2
    elif command -v dnf >/dev/null; then
      printf '  %s install %s ca-certificates\n' "${package_cmd[*]}" "${packages[*]}" >&2
    else
      printf '  请用本机包管理器安装缺少的工具及 HTTPS 根证书。\n' >&2
    fi
    if ((!dry)); then exit 2; fi
  fi
  if ((!download_only)); then
    if ((${#missing[@]} == 0)); then
      local tools="tar  gzip  SHA-256"
      if ((need_network)); then tools="$tools  curl"; fi
      success "基础工具已就绪  $os $arch    $tools"
    fi
    if ((ready)); then
      printf '  运行环境  Node.js %s    %s\n' "$(node --version)" "$manager" >&2
    elif ((no_auto)); then
      printf '  请先安装 Node.js @ENGINE@ 和 @PNPM@，或允许安装器下载专用运行时。\n' >&2
      if ((!dry)); then exit 2; fi
    else
      printf '  运行环境  将下载并校验 Node.js %s (%s %s)，用 npx 准备 @PNPM@\n' "$node_version" "$runtime" "$arch" >&2
    fi
  fi
}
supported=0 ready=0 preflight_after_install=0
manager=''
pinned='@PNPM@'
if command -v node >/dev/null && node -e '@CHECK@' >/dev/null 2>&1; then
  supported=1
fi
if ((supported && !download_only)); then
  if command -v pnpm >/dev/null && [[ "$(COREPACK_ENABLE_NETWORK=0 pnpm --version 2>/dev/null || true)" == "${pinned#pnpm@}" ]]; then
    manager="$pinned"
    ready=1
  elif ((!no_auto)) && command -v npx >/dev/null; then
    manager="${pinned}（必要时通过 npx 获取）"
    ready=1
  fi
fi
if ((dry)); then
  printf 'CloseChat %s   %s %s\n  安装目录  %s\n  发行包    %s  (%s bytes)\n  SHA-256   %s\n' "$version" "$os" "$arch" "$prefix" "$file" "$bytes" "$expected" >&2
  printf '  来源      %s\n' "${archive:-${mirror:-$official}/$url}" >&2
  if [[ -n "$mirror" && -z "$archive" ]]; then printf '  备用      %s/%s\n' "$official" "$url" >&2; fi
  preflight
  exit 0
fi
if ((!download_only && (!portable || upgrade))); then
  [[ -t 2 ]] || die '请在交互式终端中安装。'
  if [[ ! -t 0 ]]; then exec </dev/tty; fi
fi
preflight
if ((preflight_after_install)); then preflight; fi
hash() {
  local line
  if command -v sha256sum >/dev/null; then line=$(sha256sum < "$1")
  else line=$(shasum -a 256 < "$1"); fi
  printf '%s' "${line%% *}"
}
# curl separates progress rows with CR. Keep errors and the final summary intact.
curl_progress() {
  local row last='' next=0
  while IFS= read -r -d $'\r' row || [[ -n "$row" ]]; do
    if [[ "$row" != *$'\n'* && "$row" =~ ^[[:space:]]*[0-9]+[[:space:]]+[^[:space:]]+[[:space:]]+[0-9]+[[:space:]]+([^[:space:]]+) ]]; then
      if ((SECONDS < next)) || [[ "${BASH_REMATCH[1]}" == "$last" ]]; then continue; fi
      last="${BASH_REMATCH[1]}"
      next=$((SECONDS+5))
    fi
    printf '%s\n' "$row" >&2
  done
}
fetch() {
  local rc
  local flags=(-q --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 12 --speed-limit 256 --speed-time 40 --max-time 7200 -fL)
  if [[ -n "${CLCT_CA_FILE:-}" ]]; then flags+=(--cacert "$CLCT_CA_FILE"); fi
  if [[ -f "$work/transfer.mjs" ]]; then
    if node "$work/transfer.mjs" "$2" "$bytes" "$1" "${flags[@]}"; then return 0; else rc=$?; fi
  else
    step "$title" "正在下载 ${1##*/}"
    printf '  %s\n  保存  %s\n' "$1" "$2" >&2
    if [[ ! -t 2 ]]; then flags+=(-sS); fi
    if curl "${flags[@]}" -o "$2" --write-out '  节点  %{remote_ip}:%{remote_port}   HTTP %{http_code}   %{size_download} B   %{speed_download} B/s   %{time_total} s\n' "$1" 2>&1 | curl_progress; then return 0; else rc=$?; fi
  fi
  if ((rc >= 128)); then exit "$rc"; fi
  if ((rc == 23 || rc == 26 || rc == 27)); then die '写入失败，请检查临时目录的权限和可用空间。'; fi
  return "$rc"
}
download() {
  local primary="$1" fallback="$2" path="$3" destination="$4"
  command -v curl >/dev/null || die '请先安装 curl。'
  if [[ -n "$primary" ]]; then
    if fetch "${primary%/}/$path" "$destination"; then return 0; fi
    printf '  镜像下载失败，正在尝试官方源。\n' >&2
  fi
  fetch "$fallback/$path" "$destination" || die '下载失败。请检查网络或改用 --mirror、--node-mirror，已有发行包可用 --archive。'
}
cleanup() {
  if [[ -d "$work" ]] && ! rm -rf -- "$work"; then
    printf '临时目录清理失败，请检查 %s\n' "$work" >&2
  fi
}
work="$(mktemp -d "${TMPDIR:-/tmp}/clct.XXXXXXXX")"
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
if [[ -z "$archive" ]]; then
  archive="$work/$file"
  if ((supported)); then
    cat > "$work/transfer.mjs" <<'CLCT_TRANSFER'
@TRANSFER@
CLCT_TRANSFER
  fi
  download "$mirror" "$official" "$url" "$archive"
else
  printf '  本地文件  %s\n' "$archive" >&2
fi
[[ -f "$archive" ]] || die "未找到发行包  $archive"
[[ "$(hash "$archive")" == "$expected" ]] || die '发行包校验失败，已停止安装。SHA-256 mismatch'
success 'CloseChat 发行包校验通过。'
if ((download_only)); then exit 0; fi
command -v tar >/dev/null || die '请先安装 tar。'
step "$title" '正在解压发行包'
mkdir "$work/app"
tar -xzf "$archive" -C "$work/app"
if ((!ready)); then
  bytes=0
  name="node-v$node_version-$runtime-$arch.tar.gz"
  download "$node_mirror" '@NODERELEASES@' "v$node_version/$name" "$work/$name"
  [[ "$(hash "$work/$name")" == "$node_hash" ]] || die 'Node.js 校验失败，已停止安装。SHA-256 mismatch'
  success 'Node.js 校验通过。'
  step "$title" "解压并检查 Node.js $node_version 和 npx"
  tar -xzf "$work/$name" -C "$work"
  export PATH="$work/${name%.tar.gz}/bin:$PATH"
  node -e '@CHECK@' && npx --version >/dev/null || die '专用运行时无法启动，请核对操作系统、CPU 架构和运行库。'
  success "Node.js $(node --version) 已就绪"
fi
options=(install "--prefix=$prefix")
if ((portable)); then options+=(--portable); fi
if ((upgrade)); then options+=(--upgrade); fi
if ((repair)); then options+=(--repair); fi
CLCT_ARCHIVE_SHA256="$expected" CLCT_MIRROR="$mirror" CLCT_REPAIR_SLOT="$confirmed_slot" \
  node "$work/app/packages/api-server/dist/cli.js" "${options[@]}"
)
