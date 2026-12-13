// 多节点网络：节点身份（本机持钥）+ peer 解析 + JSON HTTP 辅助
// 每个验证节点在自己的机器上跑一份 server，私钥只存自己的 DATA 目录，
// 通过 PEERS 环境变量互相发现，gossip 同步账本条目，远程多签封子链块。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { generateKeyPair } from "../core/crypto.js";
import { didFromPublicKey } from "../core/did.js";
import type { NodeIdentity } from "../ledger/registry.js";

export function loadNodeIdentity(dataDir: string, name?: string): NodeIdentity {
  mkdirSync(dataDir, { recursive: true });
  const p = join(dataDir, "node.json");
  if (existsSync(p)) {
    const s = JSON.parse(readFileSync(p, "utf8")) as NodeIdentity;
    return s;
  }
  const keys = generateKeyPair();
  const identity: NodeIdentity = {
    did: didFromPublicKey(keys.publicKey),
    name: name || hostname(),
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
  };
  writeFileSync(p, JSON.stringify(identity, null, 2));
  return identity;
}

// PEERS=http://10.0.0.2:8788,http://10.0.0.3:8788
export function parsePeers(): string[] {
  return (process.env.PEERS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter((s) => /^https?:\/\//.test(s));
}

export async function postJson(url: string, body: unknown, timeoutMs = 6000): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// 即时推送（失败忽略——定时 sync 会兜底追赶）
export function fireAndForget(url: string, body: unknown) {
  postJson(url, body, 4000).catch(() => {});
}
