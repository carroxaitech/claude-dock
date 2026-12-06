#!/usr/bin/env bash
set -euo pipefail

REPO="${CLAUDEDOCK_REPO:-carroxaitech/claude-dock}"
MIRROR="${CLAUDEDOCK_MIRROR:-}"
BIN_DIR="${CLAUDEDOCK_BIN_DIR:-$HOME/.local/bin}"
HOME_DIR="${CLAUDEDOCK_HOME:-$HOME/.claudedock}"

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "Only Linux x86_64 is supported by this installer." >&2
  exit 1
fi

apply_mirror() {
  local url="$1"
  if [ -n "$MIRROR" ]; then
    local base="${MIRROR%/}/"
    echo "${base}${url}"
  else
    echo "$url"
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

MANIFEST_URL="$(apply_mirror "https://github.com/${REPO}/releases/latest/download/latest.json")"
echo "[claudedock] Fetching manifest from ${MANIFEST_URL} ..."
curl -fsSL "$MANIFEST_URL" -o "$TMP_DIR/latest.json"

read -r VERSION ASSET_URL ASSET_SHA ASSET_NAME < <(
  python3 - "$TMP_DIR/latest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], "r", encoding="utf-8"))
a = m.get("assets", {}).get("agentLinux")
if not a:
    sys.exit("agentLinux asset missing in latest.json")
print(m["version"], a["url"], a["sha256"], a["name"])
PY
)

DL_URL="$(apply_mirror "$ASSET_URL")"
echo "[claudedock] Downloading v${VERSION} (${ASSET_NAME}) ..."
curl -fsSL "$DL_URL" -o "$TMP_DIR/pkg.zip"

ACTUAL_SHA="$(sha256sum "$TMP_DIR/pkg.zip" | awk '{print $1}')"
if [ "${ACTUAL_SHA,,}" != "${ASSET_SHA,,}" ]; then
  echo "[claudedock] SHA-256 mismatch! expected=${ASSET_SHA} actual=${ACTUAL_SHA}" >&2
  exit 1
fi

python3 - "$TMP_DIR/pkg.zip" "$TMP_DIR/unpacked" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as z:
    z.extractall(sys.argv[2])
PY

mkdir -p "$BIN_DIR" "$HOME_DIR"
install -m 755 "$TMP_DIR/unpacked/claudedock" "$BIN_DIR/claudedock"
if [ -f "$TMP_DIR/unpacked/config.json.example" ]; then
  cp -f "$TMP_DIR/unpacked/config.json.example" "$HOME_DIR/config.json.example"
  if [ ! -f "$HOME_DIR/config.json" ]; then
    cp "$HOME_DIR/config.json.example" "$HOME_DIR/config.json"
  fi
fi

echo ""
echo "[claudedock] Installed v${VERSION} -> ${BIN_DIR}/claudedock"
echo "[claudedock] Config directory -> ${HOME_DIR}"
if ! echo ":$PATH:" | grep -q ":${BIN_DIR}:"; then
  echo "[claudedock] Tip: add ${BIN_DIR} to PATH: export PATH=\"${BIN_DIR}:\$PATH\""
fi
if [ "$(id -u)" -eq 0 ]; then
  echo "[claudedock] Warning: running as root. Linux Claude Code forbids --dangerously-skip-permissions as root; switch to a non-root user."
fi
echo "[claudedock] Next: run '${BIN_DIR}/claudedock menu' to configure Hub / Feishu / Telegram & pair phone."
