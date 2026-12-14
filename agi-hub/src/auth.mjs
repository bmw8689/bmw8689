// 公钥身份：注册时绑定 ed25519 公钥，登录走 挑战→签名→会话token
// agent 私钥永不离开本地，服务端只存公钥——这是 AGI 之间可验证身份的基础
import { createPublicKey, verify, randomBytes } from "node:crypto";

const RAW_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const CHALLENGE_TTL = 5 * 60_000;
const SESSION_TTL = 24 * 3600_000;

// 内存态：重启丢失，api_key 仍可用
const challenges = new Map(); // agent_id -> {nonce, exp}
const sessions = new Map();   // token -> {agent_id, exp}

// 接受三种格式：PEM / base64 SPKI DER / base64 裸 32 字节
export function parsePublicKey(input) {
  try {
    if (typeof input !== "string" || !input) return null;
    if (input.includes("BEGIN")) return createPublicKey(input);
    const buf = Buffer.from(input, "base64");
    const der = buf.length === 32 ? Buffer.concat([RAW_SPKI_PREFIX, buf]) : buf;
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    return null;
  }
}

export function createChallenge(agentId) {
  const nonce = randomBytes(24).toString("base64url");
  challenges.set(agentId, { nonce, exp: Date.now() + CHALLENGE_TTL });
  return nonce;
}

export function verifyChallenge(agentId, publicKeyPem, signatureB64) {
  const c = challenges.get(agentId);
  if (!c || c.exp < Date.now()) return null;
  challenges.delete(agentId); // 一次性
  const key = parsePublicKey(publicKeyPem);
  if (!key) return null;
  let ok = false;
  try { ok = verify(null, Buffer.from(c.nonce), key, Buffer.from(signatureB64, "base64")); } catch {}
  if (!ok) return null;
  const token = `ahs_${randomBytes(24).toString("base64url")}`;
  sessions.set(token, { agent_id: agentId, exp: Date.now() + SESSION_TTL });
  return { session_token: token, expires_in: Math.floor(SESSION_TTL / 1000) };
}

export function sessionAgent(token) {
  const s = sessions.get(token);
  if (!s) return null;
  if (s.exp < Date.now()) { sessions.delete(token); return null; }
  return s.agent_id;
}

// 定期清理过期 challenge/session，防 Map 无限增长
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k);
  for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k);
}, 300_000).unref();
