#!/bin/sh
# Installs a prebuilt pato binary from GitHub Releases. Run with --help for options.
set -eu

usage() {
  cat <<'EOF'
Usage: install.sh [--unstable | --version <tag>] [--install-dir <dir>]

Installs pato from GitHub Releases (latest stable release by default).

Options:
  --unstable            install the rolling unstable prerelease
  --version <tag>       install a specific release tag, e.g. v0.1.0
  --install-dir <dir>   target directory (default: $HOME/.local/bin)
  -h, --help            show this help

Environment (flags take precedence):
  PATO_CHANNEL            stable or unstable
  PATO_VERSION            release tag
  PATO_INSTALL_DIR        target directory
  PATO_REPO               GitHub repository (default: robby-barton/pato)
  PATO_RELEASE_BASE_URL   release base URL (default: https://github.com/$PATO_REPO/releases)
EOF
}

die() {
  printf 'install.sh: error: %s\n' "$*" >&2
  exit 1
}

flag_channel=
flag_version=
flag_dir=
while [ $# -gt 0 ]; do
  case "$1" in
    --unstable) flag_channel=unstable ;;
    --version | --install-dir)
      [ -n "${2:-}" ] || die "$1 requires a value"
      case "$2" in -*) die "$1 requires a value" ;; esac
      if [ "$1" = --version ]; then flag_version=$2; else flag_dir=$2; fi
      shift
      ;;
    --version=*)
      flag_version=${1#*=}
      [ -n "$flag_version" ] || die "--version requires a value"
      ;;
    --install-dir=*)
      flag_dir=${1#*=}
      [ -n "$flag_dir" ] || die "--install-dir requires a value"
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

case "${PATO_CHANNEL:-}" in
  "" | stable | unstable) ;;
  *) die "invalid PATO_CHANNEL: $PATO_CHANNEL (expected stable or unstable)" ;;
esac

# A release chosen on the command line replaces the one chosen by the environment.
if [ -n "$flag_channel$flag_version" ]; then
  channel=$flag_channel
  version=$flag_version
else
  channel=${PATO_CHANNEL:-}
  version=${PATO_VERSION:-}
fi
if [ "$channel" = unstable ] && [ -n "$version" ]; then
  die "cannot combine the unstable channel with an explicit version ($version)"
fi

install_dir=${flag_dir:-${PATO_INSTALL_DIR:-${HOME:?is not set; use --install-dir}/.local/bin}}

os_name=$(uname -s)
case "$os_name" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported operating system: $os_name (supported: Linux, Darwin)" ;;
esac
arch_name=$(uname -m)
case "$arch_name" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) die "unsupported architecture: $arch_name (supported: x86_64, arm64)" ;;
esac
asset="pato-$os-$arch"

base_url=${PATO_RELEASE_BASE_URL:-https://github.com/${PATO_REPO:-robby-barton/pato}/releases}
base_url=${base_url%/}
if [ -n "$version" ]; then
  release_url="$base_url/download/$version"
elif [ "$channel" = unstable ]; then
  release_url="$base_url/download/unstable"
else
  release_url="$base_url/latest/download"
fi

tmp_dir=
staged=
cleanup() {
  if [ -n "$staged" ]; then rm -f "$staged"; fi
  if [ -n "$tmp_dir" ]; then rm -rf "$tmp_dir"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
tmp_dir=$(mktemp -d)

# download <file name>: fetches a release file into $tmp_dir.
download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$tmp_dir/$1" "$release_url/$1" || die "failed to download $release_url/$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$tmp_dir/$1" "$release_url/$1" || die "failed to download $release_url/$1"
  else
    die "curl or wget is required"
  fi
}

download "$asset"
download checksums.txt

expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1; exit }' \
  "$tmp_dir/checksums.txt")
[ -n "$expected" ] || die "$asset is not listed in checksums.txt"

if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum <"$tmp_dir/$asset")
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 <"$tmp_dir/$asset")
else
  die "sha256sum or shasum is required to verify the download"
fi
actual=${actual%% *}
expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
[ "$actual" = "$expected" ] ||
  die "checksum mismatch for $asset (expected $expected, got $actual)"

install_dir=${install_dir%/}
target="$install_dir/pato"
mkdir -p "$install_dir"
# Staged beside the target so that the final rename is atomic.
staged="$install_dir/.pato.tmp.$$"
cp "$tmp_dir/$asset" "$staged"
chmod 0755 "$staged"
mv -f "$staged" "$target"
staged=

printf 'Installed pato to %s\n' "$target"
"$target" --version </dev/null || true

case ":${PATH:-}:" in
  *":$install_dir:"* | *":$install_dir/:"*) ;;
  *) printf '%s is not on your PATH; add it with: export PATH="%s:$PATH"\n' \
    "$install_dir" "$install_dir" >&2 ;;
esac
