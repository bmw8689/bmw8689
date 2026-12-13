# dchat

去中心化聊天平台原型:浏览器之间通过 WebRTC DataChannel 直连通信,消息不经过服务器;服务器只负责极小的信令中继(交换 SDP/ICE)。

## 架构

```
apps/web          浏览器 UI(只依赖 @dchat/core 的抽象接口)
packages/core     消息模型 + Transport 接口 + ChatClient(业务无关)
packages/transport-webrtc   WebRTC 全连接网格传输(可替换实现)
apps/signaling    信令中继 + 静态托管(Node + ws,看不到聊天内容)
```

`Transport` 接口是整个系统的可插拔接缝:后续可新增 `transport-libp2p`、`transport-nostr` 等实现,上层代码零改动。

## 运行

```bash
npm install
npm run dev          # 构建前端并启动服务
# 打开 http://localhost:8787 两个标签页,输入相同房间码即可互发 P2P 消息
```

## 参与开发

本项目公开、共同开发。上手方式与代码边界约定见 [CONTRIBUTING.md](CONTRIBUTING.md),任务在 [Issues](../../issues) 中认领。

## 许可证

AGPL-3.0,详见 [LICENSE](LICENSE)。任何基于本项目提供网络服务的衍生版本必须同样开源。

## 路线图

- [ ] 端到端加密身份(密钥对替代随机 UUID)
- [ ] 离线消息(引入 Nostr relay 或 store-and-forward 传输)
- [ ] TURN 服务器支持(对称 NAT 场景)
- [ ] libp2p 传输实现(去除中心化信令依赖)
