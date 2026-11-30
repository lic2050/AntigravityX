#!/bin/sh
set -eu

SRC_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
LEGACY_DIR="${HOME}/.gemini/config/plugins/gemini-quota"
DEST_DIR="${HOME}/.gemini/config/plugins/antigravity-x"

# 清理旧版插件目录，避免双份 sidecar 同时运行
if [ -d "${LEGACY_DIR}" ]; then
  rm -rf "${LEGACY_DIR}"
fi

mkdir -p "${DEST_DIR}/sidecars/quota-bar"
cp "${SRC_DIR}/plugin.json" "${DEST_DIR}/plugin.json"
cp "${SRC_DIR}/sidecars/quota-bar/sidecar.json" "${DEST_DIR}/sidecars/quota-bar/sidecar.json"
cp "${SRC_DIR}/sidecars/quota-bar/main.mjs" "${DEST_DIR}/sidecars/quota-bar/main.mjs"

echo "已安装 AntigravityX 插件到: ${DEST_DIR}"
