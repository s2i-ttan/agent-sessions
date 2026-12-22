#!/bin/bash
set -euo pipefail

# Run only after Bash has received the whole function over the pipe.
main() {
  if [[ $(uname -s) != Darwin || $EUID == 0 ]]; then
    echo 'Run this installer on macOS as your login user, without sudo.' >&2
    exit 1
  fi

  umask 077
  root="$HOME/.local/share/agent-sessions"
  app="$root/app"
  if [[ -L "$app" || ( -e "$app" && ! -f "$app/.curl-install" ) ]]; then
    echo "Refusing to replace an unmanaged path: $app" >&2
    exit 1
  fi
  mkdir -p "$root"
  stage=$(mktemp -d "$root/.install.XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  mkdir "$stage/app"
  echo 'Downloading Agent Sessions…'
  curl -fsSL https://codeload.github.com/s2i-ttan/agent-sessions/tar.gz/refs/heads/main -o "$stage/source.tar.gz"
  tar -xzf "$stage/source.tar.gz" -C "$stage/app" --strip-components=1
  test -f "$stage/app/scripts/install-launchd.sh"
  touch "$stage/app/.curl-install"

  if ! node -e 'process.exit(parseInt(process.versions.node) >= 24 ? 0 : 1)' 2>/dev/null; then
    case $(uname -m) in
      arm64) arch=arm64 ;;
      x86_64) arch=x64 ;;
      *) echo 'Unsupported Mac architecture.' >&2; exit 1 ;;
    esac
    echo "Downloading Node.js 24 for $arch…"
    base=https://nodejs.org/dist/latest-v24.x
    curl -fsSL "$base/SHASUMS256.txt" -o "$stage/checksums"
    read -r sha file < <(awk -v arch="$arch" '$2 ~ ("^node-v24[.][0-9]+[.][0-9]+-darwin-" arch "[.]tar[.]gz$") { print; exit }' "$stage/checksums")
    curl -fsSL "$base/$file" -o "$stage/node.tar.gz"
    (cd "$stage" && printf '%s  node.tar.gz\n' "$sha" | shasum -a 256 -c -)
    tar -xzf "$stage/node.tar.gz" -C "$stage/app" --strip-components=1 "${file%.tar.gz}/bin/node"
    "$stage/app/bin/node" --version
    export PATH="$app/bin:$PATH"
  fi

  if [[ -d "$app" ]]; then
    mv "$app" "$stage/previous"
  fi
  if ! mv "$stage/app" "$app" || ! /bin/bash "$app/scripts/install-launchd.sh"; then
    if [[ -d "$stage/previous" ]]; then
      echo 'Update failed. Restoring the previous installation.' >&2
      trap - EXIT
      if [[ -d "$app" ]]; then
        mv "$app" "$stage/failed"
      fi
      mv "$stage/previous" "$app"
      trap 'rm -rf "$stage"' EXIT
      PATH="$app/bin:$PATH" /bin/bash "$app/scripts/install-launchd.sh"
    elif [[ -f "$app/.curl-install" ]]; then
      /bin/bash "$app/scripts/uninstall-launchd.sh"
    fi
    exit 1
  fi
}

main
