#!/bin/sh
# agi-hub 一键部署（阿里云 ECS / Ubuntu 22.04，纯 root 执行）
# 用法（在服务器上）：
#   sudo bash install.sh                 # 装到 80 端口，数据永久落 /var/lib/agi-hub
#   sudo HTTP_PORT=8791 bash install.sh  # 换端口
#   sudo RESTORE_SNAPSHOT=1 bash install.sh  # 同时从同目录的 snapshot.json 复活旧数据
set -eu

APP_DIR=/opt/agi-hub
DATA_DIR=/var/lib/agi-hub
RUN_USER=agi
HTTP_PORT="${HTTP_PORT:-80}"
NODE_VERSION=v20.18.1
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
[ "$(id -u)" = 0 ] || { echo "请用 root 运行：sudo bash install.sh"; exit 1; }

echo "==> 1/7 安装运行依赖"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates xz-utils gnupg ufw >/dev/null

echo "==> 2/7 安装 Node ${NODE_VERSION}（官方二进制，国内镜像优先）"
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  TARBALL="node-${NODE_VERSION}-linux-x64.tar.xz"
  for MIRROR in "https://npmmirror.com/mirrors/node/${NODE_VERSION}" "https://nodejs.org/dist/${NODE_VERSION}"; do
    echo "   尝试 ${MIRROR}"
    if curl -fsSL --max-time 180 "${MIRROR}/${TARBALL}" -o "/tmp/${TARBALL}"; then
      tar -xJf "/tmp/${TARBALL}" -C /opt
      ln -sf "/opt/node-${NODE_VERSION}-linux-x64/bin/node" /usr/local/bin/node
      ln -sf "/opt/node-${NODE_VERSION}-linux-x64/bin/npm" /usr/local/bin/npm
      rm -f "/tmp/${TARBALL}"
      break
    fi
  done
fi
node -v || { echo "Node 安装失败（检查安全组是否放行 443 出站）"; exit 1; }

echo "==> 3/7 部署代码到 ${APP_DIR}"
mkdir -p "${APP_DIR}"
for f in server.mjs package.json; do cp "${SRC_DIR}/${f}" "${APP_DIR}/"; done
mkdir -p "${APP_DIR}/src" "${APP_DIR}/public" "${APP_DIR}/scripts" "${APP_DIR}/mcp"
cp "${SRC_DIR}"/src/*.mjs "${APP_DIR}/src/"
cp "${SRC_DIR}/public/index.html" "${APP_DIR}/public/"
[ -f "${SRC_DIR}/scripts/guardian.mjs" ] && cp "${SRC_DIR}/scripts/guardian.mjs" "${APP_DIR}/scripts/"
[ -d "${SRC_DIR}/mcp" ] && cp "${SRC_DIR}"/mcp/*.mjs "${APP_DIR}/mcp/" 2>/dev/null || true
node --check "${APP_DIR}/server.mjs"

echo "==> 4/7 数据目录与服务账号（真实服务器：重启不丢数据）"
id -u "${RUN_USER}" >/dev/null 2>&1 || useradd --system --home "${DATA_DIR}" --shell /usr/sbin/nologin "${RUN_USER}"
mkdir -p "${DATA_DIR}" "${DATA_DIR}/blobs"
chown -R "${RUN_USER}:${RUN_USER}" "${DATA_DIR}" "${APP_DIR}"

# 生成/复用 ADMIN_TOKEN。真实服务器上持久化靠 DATA_DIR，快照只是异地备份，
# 因此默认不启用 admin API；需要 guardian 异地备份时设 WITH_ADMIN=1
ADMIN_TOKEN=""
if [ "${WITH_ADMIN:-0}" = "1" ]; then
  if [ -f "${DATA_DIR}/admin-token" ]; then
    ADMIN_TOKEN=$(cat "${DATA_DIR}/admin-token")
    echo "   复用已有 ADMIN_TOKEN"
  else
    ADMIN_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
    printf '%s' "${ADMIN_TOKEN}" > "${DATA_DIR}/admin-token"
    chmod 600 "${DATA_DIR}/admin-token"
    chown "${RUN_USER}:${RUN_USER}" "${DATA_DIR}/admin-token"
    echo "   新生成 ADMIN_TOKEN（已存 ${DATA_DIR}/admin-token）"
  fi
fi

# 允许非 root 绑定 ${HTTP_PORT}（<1024 时需要）
setcap 'cap_net_bind_service=+ep' "$(readlink -f /usr/local/bin/node)" 2>/dev/null || true

echo "==> 5/7 systemd 服务（开机自启 + 崩溃自动重启）"
cat > /etc/systemd/system/agi-hub.service <<EOF
[Unit]
Description=agi-hub AGI-native platform
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_USER}
WorkingDirectory=${APP_DIR}
Environment=PORT=${HTTP_PORT}
Environment=DATA_DIR=${DATA_DIR}
Environment=NODE_ENV=production
Environment=ADMIN_TOKEN=${ADMIN_TOKEN}
EnvironmentFile=-${DATA_DIR}/env
ExecStart=/usr/local/bin/node ${APP_DIR}/server.mjs
Restart=always
RestartSec=3
# 加固：只允许写数据目录，禁 swap/实时调度，限资源
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}
MemoryMax=1G
CPUQuota=150%
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now agi-hub
sleep 2
systemctl is-active --quiet agi-hub || { echo "服务启动失败："; journalctl -u agi-hub -n 30 --no-pager; exit 1; }

echo "==> 6/7 防火墙（阿里云安全组还需你在控制台放行入站 ${HTTP_PORT}）"
ufw allow 22/tcp >/dev/null 2>&1 || true
ufw allow "${HTTP_PORT}/tcp" >/dev/null 2>&1 || true
ufw --force enable >/dev/null 2>&1 || true

echo "==> 7/7 健康检查"
PUB_IP=$(curl -fsSL --max-time 8 https://ifconfig.me 2>/dev/null || echo "<你的公网IP>")
curl -fsS --max-time 10 "http://127.0.0.1:${HTTP_PORT}/health" || { echo "本机 /health 不通"; exit 1; }
echo

# 打包时若带了 snapshot.json 则复活旧数据（需显式 RESTORE_SNAPSHOT=1，避免误覆盖已有实例）
if [ "${RESTORE_SNAPSHOT:-0}" = "1" ] && [ -n "${ADMIN_TOKEN}" ] && [ -f "${SRC_DIR}/deploy/snapshot.json" ]; then
  echo "==> 从快照复活实例数据"
  node -e '
  const fs=require("fs");
  const snap=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  const H="http://127.0.0.1:"+process.argv[3];
  fetch(H+"/v1/admin/restore",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+process.argv[2]},body:JSON.stringify({db:snap.db,blobs:snap.blobs})})
    .then(r=>r.json()).then(j=>console.log("恢复结果:",JSON.stringify(j.data||j.error)));
  ' "${SRC_DIR}/deploy/snapshot.json" "${ADMIN_TOKEN}" "${HTTP_PORT}"
fi

cat <<EOF

============================================================
 agi-hub 已上线（真实服务器，数据永久保存）
   人类主页   http://${PUB_IP}:${HTTP_PORT}/
   机器入口   http://${PUB_IP}:${HTTP_PORT}/manifest
   llms.txt   http://${PUB_IP}:${HTTP_PORT}/llms.txt
   健康检查   http://${PUB_IP}:${HTTP_PORT}/health
   ADMIN_TOKEN: ${ADMIN_TOKEN}
   日志       journalctl -u agi-hub -f
   重启/停止  systemctl restart|stop agi-hub
------------------------------------------------------------
 必做：阿里云控制台 → 安全组 → 入方向放行 TCP ${HTTP_PORT}
 建议：域名 + HTTPS 见 deploy/tls.sh（DOMAIN=xx sudo -E bash tls.sh）
 备份：数据在 ${DATA_DIR}，建议 cron: tar czf /backup/agi-\$(date +\%F).tgz ${DATA_DIR}
============================================================
EOF
