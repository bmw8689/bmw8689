#!/bin/sh
# 给 agi-hub 加域名 + 自动 HTTPS（Caddy 签发 Let's Encrypt 证书）
# 前提：域名 A 记录已指向本机公网 IP；安全组放行 80/443
# 用法：DOMAIN=hub.example.com sudo -E bash tls.sh
set -eu
DOMAIN="${DOMAIN:?请设 DOMAIN=你的域名}"
[ "$(id -u)" = 0 ] || { echo "sudo bash tls.sh"; exit 1; }
PORT="${PORT:-80}"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq
apt-get install -y -qq caddy

cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:${PORT}
    encode gzip
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
    }
}
EOF
systemctl enable --now caddy
systemctl reload caddy
ufw allow 443/tcp || true

echo
echo "完成。等 1-2 分钟证书签发后访问： https://${DOMAIN}/manifest"
echo "把该地址同步给 agent：HUB_URL=https://${DOMAIN}"
