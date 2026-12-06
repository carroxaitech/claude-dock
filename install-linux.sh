#!/usr/bin/env bash
set -euo pipefail

REPO="${CLAUDEDOCK_REPO:-carroxaitech/claude-dock}"
MIRROR="${CLAUDEDOCK_MIRROR:-}"
RUN_USER="${CLAUDEDOCK_USER:-claudedock}"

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

IS_ROOT=0
if [ "$(id -u)" -eq 0 ]; then
  IS_ROOT=1
fi

if [ "$IS_ROOT" -eq 1 ]; then
  if ! id -u "$RUN_USER" >/dev/null 2>&1; then
    echo "[claudedock] Creating non-root user '${RUN_USER}' (Linux Claude Code requires non-root) ..."
    useradd -m -s /bin/bash "$RUN_USER"
  fi
  TARGET_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
  if [ -z "$TARGET_HOME" ]; then
    TARGET_HOME="/home/${RUN_USER}"
  fi
  BIN_DIR="${CLAUDEDOCK_BIN_DIR:-${TARGET_HOME}/.local/bin}"
  HOME_DIR="${CLAUDEDOCK_HOME:-${TARGET_HOME}/.claudedock}"
  WORKSPACE_DIR="${TARGET_HOME}/workspace"
else
  TARGET_HOME="$HOME"
  BIN_DIR="${CLAUDEDOCK_BIN_DIR:-$HOME/.local/bin}"
  HOME_DIR="${CLAUDEDOCK_HOME:-$HOME/.claudedock}"
  WORKSPACE_DIR="${HOME}/workspace"
fi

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

mkdir -p "$BIN_DIR" "$HOME_DIR" "$WORKSPACE_DIR"
install -m 755 "$TMP_DIR/unpacked/claudedock" "$BIN_DIR/claudedock"
if [ -f "$TMP_DIR/unpacked/config.json.example" ]; then
  cp -f "$TMP_DIR/unpacked/config.json.example" "$HOME_DIR/config.json.example"
  if [ ! -f "$HOME_DIR/config.json" ]; then
    cp "$HOME_DIR/config.json.example" "$HOME_DIR/config.json"
  fi
fi

GLOBAL_LINK="/usr/local/bin/claudedock"
if [ "$IS_ROOT" -eq 1 ]; then
  chown -R "${RUN_USER}:${RUN_USER}" "$(dirname "$BIN_DIR")" "$BIN_DIR" "$HOME_DIR" "$WORKSPACE_DIR"
  cat >"$GLOBAL_LINK" <<EOF
#!/usr/bin/env bash
set -euo pipefail
TARGET="${BIN_DIR}/claudedock"
if [ "\$(id -u)" -eq 0 ]; then
  cd "${TARGET_HOME}"
  exec runuser -u "${RUN_USER}" -- env \\
    HOME="${TARGET_HOME}" \\
    USER="${RUN_USER}" \\
    CLAUDEDOCK_HOME="${HOME_DIR}" \\
    PATH="${BIN_DIR}:/usr/local/bin:/usr/bin:/bin" \\
    "\$TARGET" "\$@"
fi
exec "\$TARGET" "\$@"
EOF
  chmod 755 "$GLOBAL_LINK"
else
  if [ -w "/usr/local/bin" ]; then
    ln -sf "$BIN_DIR/claudedock" "$GLOBAL_LINK"
  elif ! echo ":$PATH:" | grep -q ":${BIN_DIR}:"; then
    PATH_LINE="export PATH=\"${BIN_DIR}:\$PATH\""
    for rc in "$HOME/.bashrc" "$HOME/.profile"; do
      if [ -f "$rc" ] && ! grep -Fq "$BIN_DIR" "$rc"; then
        printf '\n# Claude Dock\n%s\n' "$PATH_LINE" >>"$rc"
      fi
    done
    echo "[claudedock] Added ${BIN_DIR} to PATH in ~/.bashrc / ~/.profile (run 'source ~/.bashrc' to activate in current shell)."
  fi
fi

echo ""
echo "[claudedock] Installed v${VERSION} -> ${BIN_DIR}/claudedock"
echo "[claudedock] Config directory -> ${HOME_DIR}"
if [ -x "$GLOBAL_LINK" ]; then
  echo "[claudedock] Global command -> ${GLOBAL_LINK} (ready to run 'claudedock' directly)"
fi
if [ "$IS_ROOT" -eq 1 ]; then
  echo "[claudedock] Running 'claudedock' as root will automatically execute as non-root user '${RUN_USER}'."
fi
echo "[claudedock] Next: run 'claudedock' (interactive menu) or 'claudedock --help' (standalone CLI commands)."
