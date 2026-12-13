// Agent-native 认证：challenge-response 取代验证码/手机号
// 服务端发 nonce，agent 用 DID 私钥签名回传；同时可要求附带 VP 以携带声誉/权限凭证
import { signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";

export interface AuthSession {
  sessionId: string;
  did: string;
  challenge: string;
  issuedAt: number;
  expiresAt: number;
  verified: boolean;
}

const TTL_MS = 5 * 60 * 1000;
const sessions = new Map<string, AuthSession>();

export function beginAuth(did: string): AuthSession {
  const session: AuthSession = {
    sessionId: nonce(),
    did,
    challenge: nonce() + nonce(),
    issuedAt: Date.now(),
    expiresAt: Date.now() + TTL_MS,
    verified: false,
  };
  sessions.set(session.sessionId, session);
  return session;
}

export function completeAuth(
  sessionId: string,
  signature: string,
  registry: Registry
): { ok: boolean; detail: string } {
  const s = sessions.get(sessionId);
  if (!s) return { ok: false, detail: "会话不存在" };
  if (Date.now() > s.expiresAt) return { ok: false, detail: "挑战已过期" };
  const doc = registry.resolve(s.did);
  if (!doc) return { ok: false, detail: "DID 未注册" };
  if (registry.isDidRevoked(s.did)) return { ok: false, detail: "DID 已吊销" };
  const vm = doc.verificationMethod[0];
  const ok = verifyBytes(s.challenge, signature, vm.publicKeyBase64);
  s.verified = ok;
  return { ok, detail: ok ? "私钥持有证明通过" : "签名无效：非本人操作" };
}

// 客户端侧：agent 应答挑战
export function respondToChallenge(challenge: string, agent: AgentIdentity): string {
  return signBytes(challenge, agent.keys.privateKey);
}
