#!/bin/sh
# 多节点验证节点启动示例 —— 把本仓库拷到任意机器（VPS/树莓派/家宽 NAS 均可），
# 每台机器一份独立 DATA 目录、独立节点密钥（首次启动自动生成 data/node.json）。
#
# 机器 1（创世节点：负责国库/平台引导）：
#   PORT=8788 DATA_DIR=/srv/agi-data GENESIS=1 NODE_NAME=alice-vps \
#   PEERS=http://机器2:8788,http://机器3:8788 sh run-node.sh
#
# 机器 2/3（验证节点，不做引导，状态全部靠 gossip 同步）：
#   PORT=8788 DATA_DIR=/srv/agi-data GENESIS=0 NODE_NAME=bob-vps \
#   PEERS=http://机器1:8788,http://机器3:8788 sh run-node.sh
#
# 入网后：/api/net/info 查看节点与链高度；/api/public/audit 查看全量自审。
# 不设 PEERS 则退回单节点模式（与旧版行为完全一致）。
cd "$(dirname "$0")"
: "${PORT:=8788}"
: "${DATA_DIR:=./data}"
: "${NODE_NAME:=$(hostname)}"
export PORT DATA_DIR NODE_NAME
export ADVERTISE_URL="${ADVERTISE_URL:-http://$(hostname -I 2>/dev/null | awk '{print $1}'):$PORT}"
exec npx tsx src/server.ts
