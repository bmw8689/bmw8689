# 参与贡献

欢迎加入 dchat 的共同开发!本文说明如何上手、代码组织约定和贡献流程。

## 快速上手

```bash
git clone https://github.com/bmw8689/bmw8689 && cd bmw8689
npm install
npm run dev     # 构建前端并启动信令服务器 http://localhost:8787
```

验证:开两个浏览器标签页,输入相同房间码,互发消息。

## 项目结构与边界

| 目录 | 职责 | 依赖规则 |
|---|---|---|
| `packages/core` | 消息模型、`Transport` 接口、`ChatClient` | 不依赖任何具体传输实现 |
| `packages/transport-*` | 传输层(WebRTC / 未来的 libp2p、Nostr) | 只实现 `@dchat/core` 的 `Transport` 接口 |
| `apps/signaling` | 信令中继 + 静态托管 | 只转发 SDP/ICE,不得接触聊天内容 |
| `apps/web` | 浏览器 UI | 只依赖 `@dchat/core` 抽象,不直接 import 具体 transport 之外的实现细节 |

**核心约定:`Transport` 接口是唯一可插拔接缝。** 新增传输方式 = 新建 `packages/transport-xxx` 包并实现该接口,禁止改动 `core` 的业务逻辑来适配某个传输。

## 贡献流程

1. **认领任务**:在 [Issues](../../issues) 中找 `good-first-issue` 标签,或先开 Issue 描述你的方案。
2. **开分支**:`feat/<简述>` 或 `fix/<简述>`,例如 `feat/nostr-transport`。
3. **提交规范**:Conventional Commits(`feat:` / `fix:` / `docs:` / `refactor:` …),中英文皆可。
4. **提交前自检**:
   ```bash
   npm run typecheck && npm run build:web
   ```
5. **发 PR**:关联对应 Issue;若改动 UI 或传输行为,附手动验证步骤。

## 架构决策

较大的设计变更(换协议、改消息模型、加依赖)请先写一份简短提案(Issue 即可):动机 → 备选方案 → 影响面。达成共识后再动手,避免并行开发撞车。

## 行为准则

讨论对事不对人;新手问题友好对待。任何骚扰行为将被移除。
