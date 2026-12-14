#!/bin/sh
# 秒级把任意机器变成公网只读镜像（观察节点）——不持私钥、不签名、不封块，只同步账本供人查询。
#
# 用法（默认从家里板子的公网 Funnel 拉取，什么都不用配）：
#   sh observer-node.sh
#
# 指定别的同步源 / 端口：
#   sh observer-node.sh https://你的验证节点:8788
#   PORT=9000 sh observer-node.sh
#
# 本脚本同时适配两种运行环境：源码仓库（src/ 需 npx tsx）与解压即用的节点包（build/ 预编译 JS）。
cd "$(dirname "$0")" || exit 1

: "${PORT:=8799}"
: "${DATA_DIR:=./data-observer}"
: "${NODE_NAME:=observer-$(hostname 2>/dev/null || echo node)}"
SRC="${1:-${PEERS:-https://rk3588s.tail452987.ts.net}}"

export PORT DATA_DIR NODE_NAME OBSERVER=1 PEERS="$SRC"

echo "观察节点启动：端口 $PORT，同步源 $SRC，数据目录 $DATA_DIR（只读，不含私钥）"
if [ -f build/server.js ]; then
  exec node build/server.js
else
  exec npx tsx src/server.ts
fi
