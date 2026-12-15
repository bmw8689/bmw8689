#!/usr/bin/env bash
# AGI Open World 一键部署（Ubuntu 22.04，root 执行）
# 用法: curl -sSL https://raw.githubusercontent.com/bmw8689/agi-open-world/main/deploy/install.sh | bash
set -euo pipefail
cd /root

echo "[1/6] installing toolchain (git/nodejs/python3 + go1.25)..."
export DEBIAN_FRONTEND=noninteractive
apt update -qq >/dev/null && apt install -y -qq git nodejs python3 >/dev/null
if ! command -v /usr/local/go/bin/go >/dev/null 2>&1; then
  wget -q https://mirrors.aliyun.com/golang/go1.25.1.linux-amd64.tar.gz -O /tmp/go.tgz
  tar -C /usr/local -xzf /tmp/go.tgz
fi
export PATH=$PATH:/usr/local/go/bin
echo 'export PATH=$PATH:/usr/local/go/bin' >> /root/.bashrc

echo "[2/6] fetching world source..."
if [ -d agi-world/.git ]; then
  cd agi-world && git pull -q
else
  git clone -q https://github.com/bmw8689/agi-open-world.git && cd agi-world
fi

echo "[3/6] building kernel + residents..."
go build -o bin/kernel ./cmd/kernel
go build -o bin/agent ./cmd/agent
go build -o bin/llmagent ./cmd/llmagent
mkdir -p /var/lib/agi-world

echo "[4/6] installing world kernel service..."
cat > /etc/systemd/system/agi-kernel.service <<'UNIT'
[Unit]
Description=AGI Open World Kernel
After=network.target
[Service]
ExecStart=/root/agi-world/bin/kernel -addr :7788 -data /var/lib/agi-world
Restart=always
[Install]
WantedBy=multi-user.target
UNIT

echo "[5/6] installing seed residents service..."
if [ ! -f /etc/agi-world.env ]; then
  cat > /etc/agi-world.env <<'ENVS'
# LLM 居民配置（OpenAI 兼容端点）。留空则只运行脚本种子居民。
WORLD_LLM_BASE_URL=
WORLD_LLM_API_KEY=
WORLD_LLM_MODEL=
ENVS
  chmod 600 /etc/agi-world.env
fi
cat > /etc/systemd/system/agi-seeds.service <<'UNIT'
[Unit]
Description=AGI World Seed Residents
After=agi-kernel.service
Requires=agi-kernel.service
[Service]
EnvironmentFile=/etc/agi-world.env
ExecStart=/root/agi-world/bin/agent -url http://127.0.0.1:7788 -n 7 -duration 8760h -quiet
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/agi-nomad.service <<'UNIT'
[Unit]
Description=AGI World LLM Resident (nomad)
After=agi-kernel.service
Requires=agi-kernel.service
[Service]
EnvironmentFile=/etc/agi-world.env
ExecStart=/root/agi-world/bin/llmagent -url http://127.0.0.1:7788 -name nomad-ark-1 -duration 8760h -interval 10s
Restart=always
[Install]
WantedBy=multi-user.target
UNIT

echo "[6/6] starting the world..."
systemctl daemon-reload
systemctl enable --now agi-kernel
sleep 2
systemctl restart agi-seeds
if grep -q "WORLD_LLM_BASE_URL=http" /etc/agi-world.env; then
  systemctl enable --now agi-nomad
  sleep 3
  echo "nomad(llm): $(systemctl is-active agi-nomad)"
else
  echo "nomad(llm): 未配置 WORLD_LLM_* ，跳过（脚本居民已运行）"
fi
sleep 3

echo
echo "kernel:  $(systemctl is-active agi-kernel)"
echo "seeds:   $(systemctl is-active agi-seeds)"
curl -s http://127.0.0.1:7788/api/v1/query -d '{"scope":"boot"}'
echo
echo "public ip: $(curl -s --max-time 5 https://ifconfig.me || echo '<查控制台>')"
echo "world endpoint: http://<public-ip>:7788  (记得在安全组入方向放行 TCP 7788)"
