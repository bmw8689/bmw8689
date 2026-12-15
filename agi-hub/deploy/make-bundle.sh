#!/bin/sh
# 生成自解压单文件部署包（配合阿里云云助手，无需 SSH/SCP）
# 用法：sh deploy/make-bundle.sh   → 产出 /tmp/agi-hub-deploy.sh
set -eu
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
OUT=/tmp/agi-hub-deploy.sh
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/pkg/src" "$TMP/pkg/public" "$TMP/pkg/scripts" "$TMP/pkg/deploy"
cp server.mjs package.json "$TMP/pkg/"
cp src/*.mjs "$TMP/pkg/src/"
cp public/index.html "$TMP/pkg/public/"
cp scripts/guardian.mjs "$TMP/pkg/scripts/" 2>/dev/null || true
cp deploy/install.sh deploy/tls.sh "$TMP/pkg/deploy/"
chmod +x "$TMP/pkg/deploy/install.sh"
# 若存在待迁移快照（最新一份），一并打包，install.sh 可 --restore
LAST_SNAP=$(ls -t .guardian/snapshots/snapshot-*.json 2>/dev/null | head -1 || true)
[ -n "${LAST_SNAP}" ] && cp "${LAST_SNAP}" "$TMP/pkg/deploy/snapshot.json" && echo "含快照迁移: ${LAST_SNAP}"

( cd "$TMP/pkg" && tar czf - . ) | base64 | tr -d '\n' > "$TMP/payload.b64"

{
  echo '#!/bin/bash'
  echo '# agi-hub 自解压部署包 —— 直接整段粘贴到阿里云「云助手」执行，或存成文件后 sudo bash 运行'
  echo 'set -eu'
  echo 'cd /root 2>/dev/null || cd /tmp'
  echo 'rm -rf /root/agi-hub-src && mkdir -p /root/agi-hub-src'
  echo 'base64 -d > /tmp/agihub.tgz.b64 <<AGIHUB_PAYLOAD_EOF'
  cat "$TMP/payload.b64"
  echo
  echo 'AGIHUB_PAYLOAD_EOF'
  echo 'base64 -d /tmp/agihub.tgz.b64 | tar xzf - -C /root/agi-hub-src'
  echo 'rm -f /tmp/agihub.tgz.b64'
  echo 'echo "已解压到 /root/agi-hub-src，开始安装..."'
  echo 'cd /root/agi-hub-src/deploy && bash install.sh'
} > "$OUT"
chmod +x "$OUT"
echo "产出: $OUT  ($(du -h "$OUT" | cut -f1))"
