#!/usr/bin/env bash
# Auto-instalador y actualizador oficial de ClaudToMachine para Linux (x86_64, sin sudo).
# Apunta siempre a la ultima release en https://github.com/TsureAPPS/ClaudToMachine/releases/latest
#
# Uso:
#   curl -fsSL https://tsureapps.github.io/ClaudToMachine/install.sh | bash
#   curl -fsSL https://tsureapps.github.io/ClaudToMachine/install.sh | bash -s -- --force
#   curl -fsSL https://tsureapps.github.io/ClaudToMachine/install.sh | bash -s -- --uninstall

set -euo pipefail

REPO_SLUG="TsureAPPS/ClaudToMachine"
APP_NAME="ClaudToMachine"
BIN_NAME="claudia"
LEGACY_BIN_NAME="claudtomachine"
ASSET_NAME="claudtomachine-linux-x86_64"
APP_COMMENT="Puente local entre Chrome y tu terminal para ejecutar comandos de Claude"
IS_GUI_APP="0"

INSTALL_DIR="${CTM_INSTALL_DIR:-$HOME/.local/bin}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
APP_DATA_DIR="${DATA_DIR}/claudtomachine"
VERSION_FILE="${APP_DATA_DIR}/version"
DESKTOP_FILE="${DATA_DIR}/applications/${BIN_NAME}.desktop"
ICON_FILE="${DATA_DIR}/icons/hicolor/scalable/apps/${BIN_NAME}.svg"
ICON_URL="https://tsureapps.github.io/ClaudToMachine/favicon.svg"

FORCE="${CTM_FORCE:-0}"
ADD_PATH=1
ADD_DESKTOP="${IS_GUI_APP}"
UNINSTALL=0

usage() {
  cat <<EOF
Instalador y actualizador oficial de ${APP_NAME} (Linux x86_64)

Opciones:
  -f, --force       Reinstalar incluso si ya tienes la ultima version
  -d, --dir <path>  Directorio de instalacion (por defecto: ~/.local/bin)
      --no-desktop  No crea acceso directo (.desktop)
      --no-path     No modifica ~/.bashrc ni ~/.zshrc para agregar el PATH
      --uninstall   Elimina ${APP_NAME} de tu equipo
  -h, --help        Muestra esta ayuda
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -f|--force) FORCE=1; shift ;;
    -d|--dir)
      [[ $# -ge 2 ]] || { echo "Error: --dir requiere una ruta." >&2; exit 2; }
      INSTALL_DIR="$2"; shift 2 ;;
    --no-desktop) ADD_DESKTOP=0; shift ;;
    --no-path) ADD_PATH=0; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Opcion desconocida: $1" >&2; usage; exit 2 ;;
  esac
done

BIN_DEST="${INSTALL_DIR}/${BIN_NAME}"
LEGACY_BIN_DEST="${INSTALL_DIR}/${LEGACY_BIN_NAME}"

if [[ "$UNINSTALL" -eq 1 ]]; then
  removed=0
  for target in "$BIN_DEST" "$LEGACY_BIN_DEST" "$DESKTOP_FILE" "$ICON_FILE" "$VERSION_FILE"; do
    if [[ -e "$target" || -L "$target" ]]; then
      rm -f "$target"
      removed=1
    fi
  done
  rmdir "$APP_DATA_DIR" 2>/dev/null || true
  if [[ "$removed" -eq 1 ]]; then
    echo "✓ ${APP_NAME} desinstalado correctamente."
    echo "  (Tu configuracion en ~/.config/${BIN_NAME} se conservo.)"
  else
    echo "ℹ ${APP_NAME} no estaba instalado en ${BIN_DEST}."
  fi
  exit 0
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "Error: se requiere 'curl' para descargar ${APP_NAME}." >&2
  exit 1
fi

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"
if [[ "$OS_NAME" != "Linux" ]]; then
  echo "Error: este instalador es para Linux (sistema detectado: ${OS_NAME})." >&2
  exit 1
fi
if [[ "$ARCH_NAME" != "x86_64" && "$ARCH_NAME" != "amd64" ]]; then
  echo "Error: arquitectura no soportada actualmente (${ARCH_NAME}). Se requiere x86_64." >&2
  exit 1
fi

normalize_ver() {
  local v="${1:-}"
  v="${v#v}"
  v="${v#V}"
  printf '%s' "${v%%[[:space:]]*}"
}

resolve_latest_tag() {
  local effective_url tag=""
  effective_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO_SLUG}/releases/latest" 2>/dev/null || true)"
  if [[ "$effective_url" == *"/releases/tag/"* ]]; then
    tag="${effective_url##*/releases/tag/}"
    tag="${tag%%\?*}"
    tag="${tag%%#*}"
  fi
  if [[ -z "$tag" ]]; then
    tag="$(curl -fsSL "https://api.github.com/repos/${REPO_SLUG}/releases/latest" 2>/dev/null \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  fi
  printf '%s' "$tag"
}

ensure_shell_path() {
  local shell_rc="$HOME/.bashrc"
  if [[ "${SHELL:-}" == *zsh ]]; then
    shell_rc="$HOME/.zshrc"
  fi

  local path_line="export PATH=\"${INSTALL_DIR}:\$PATH\""
  if [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
    if [[ "$ADD_PATH" -eq 1 ]]; then
      touch "$shell_rc"
      if ! grep -Fq "$INSTALL_DIR" "$shell_rc" 2>/dev/null; then
        printf '\n# %s (TsureAPPS)\n%s\n' "$APP_NAME" "$path_line" >> "$shell_rc"
        echo "✓ PATH de usuario agregado en ${shell_rc}"
      fi
      echo "→ Ejecuta 'source ${shell_rc}' o abre una nueva terminal para usar '${BIN_NAME}'."
    else
      echo "⚠ ${INSTALL_DIR} no esta en tu PATH. Agrega a tu perfil:"
      echo "    ${path_line}"
    fi
  fi
}

install_desktop_entry() {
  if [[ "$ADD_DESKTOP" -ne 1 ]]; then
    return 0
  fi

  mkdir -p "$(dirname "$DESKTOP_FILE")" "$(dirname "$ICON_FILE")"
  curl -fsSL "$ICON_URL" -o "$ICON_FILE" 2>/dev/null || true

  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=${APP_NAME}
Comment=${APP_COMMENT}
Exec=${BIN_DEST}
Icon=${BIN_NAME}
Terminal=true
Categories=Utility;Development;
StartupNotify=false
EOF

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$(dirname "$DESKTOP_FILE")" >/dev/null 2>&1 || true
  fi
  echo "✓ Acceso directo instalado en el menu de aplicaciones (${DESKTOP_FILE})"
}

echo "→ Consultando la ultima release de ${REPO_SLUG}..."
LATEST_TAG="$(resolve_latest_tag)"
LATEST_VER="$(normalize_ver "$LATEST_TAG")"

if [[ -n "$LATEST_TAG" ]]; then
  DOWNLOAD_URL="https://github.com/${REPO_SLUG}/releases/download/${LATEST_TAG}/${ASSET_NAME}"
else
  DOWNLOAD_URL="https://github.com/${REPO_SLUG}/releases/latest/download/${ASSET_NAME}"
fi

INSTALLED_VER=""
MODE="install"
if [[ -x "$BIN_DEST" ]]; then
  MODE="update"
  if [[ -f "$VERSION_FILE" ]]; then
    INSTALLED_VER="$(normalize_ver "$(cat "$VERSION_FILE" 2>/dev/null || true)")"
  fi
fi

if [[ "$MODE" == "update" && "$FORCE" -eq 0 && -n "$INSTALLED_VER" && -n "$LATEST_VER" && "$INSTALLED_VER" == "$LATEST_VER" ]]; then
  echo "✓ ${APP_NAME} v${INSTALLED_VER} ya esta instalado y actualizado en ${BIN_DEST}."
  install_desktop_entry
  ensure_shell_path
  exit 0
fi

mkdir -p "$INSTALL_DIR" "$APP_DATA_DIR"
TMP_FILE="$(mktemp "${INSTALL_DIR}/.${BIN_NAME}.tmp.XXXXXX")"
cleanup() { rm -f "$TMP_FILE"; }
trap cleanup EXIT

if [[ "$MODE" == "update" ]]; then
  echo "↻ Actualizando ${APP_NAME} (${INSTALLED_VER:+v${INSTALLED_VER} → }${LATEST_TAG:-latest})..."
else
  echo "↓ Instalando ${APP_NAME} ${LATEST_TAG:-latest} en ${BIN_DEST}..."
fi

curl -fL --progress-bar "$DOWNLOAD_URL" -o "$TMP_FILE"

if [[ ! -s "$TMP_FILE" ]]; then
  echo "Error: el archivo descargado esta vacio." >&2
  exit 1
fi

if ! head -c 4 "$TMP_FILE" | grep -q $'\x7fELF'; then
  echo "Error: el archivo descargado no parece un binario Linux valido." >&2
  exit 1
fi

chmod 755 "$TMP_FILE"
mv -f "$TMP_FILE" "$BIN_DEST"
ln -sf "$BIN_DEST" "$LEGACY_BIN_DEST" 2>/dev/null || true
trap - EXIT

if [[ -n "$LATEST_TAG" ]]; then
  printf '%s\n' "$LATEST_TAG" > "$VERSION_FILE"
fi

if [[ "$MODE" == "update" ]]; then
  echo "✓ ${APP_NAME} actualizado correctamente${LATEST_TAG:+ (${LATEST_TAG})} en ${BIN_DEST}"
else
  echo "✓ ${APP_NAME} ${LATEST_TAG:-latest} instalado correctamente en ${BIN_DEST}"
fi

install_desktop_entry
ensure_shell_path
echo "→ Listo. Ejecuta '${BIN_NAME}' para iniciar el chat/servidor (escribe /extencion dentro para instalar la extension en Chrome)."
echo "  (También disponible '${BIN_NAME} install-extension' y '${BIN_NAME} mcp'.)"
