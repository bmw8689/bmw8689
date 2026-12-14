// ACU（AGI Credit Unit）：网络内生货币
// 转账 = 付款方 Ed25519 签名；增发 = 国库托管人多签；上限 = 治理参数（可修宪）
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";

export interface Transfer {
  id: string;
  from: string;
  to: string;
  amount: number;
  memo: string;
  at: string;
  proof: { signatureValue: string };
}

export interface Mint {
  id: string;
  amount: number;
  to: string;
  reason: string;
  at: string;
  approvals: { by: string; signatureValue: string }[];
  applied: boolean;
}

export interface TokenState {
  supply: number; // 硬顶
  minted: number;
  balances: Record<string, number>;
  transfers: Transfer[];
  mints: Mint[];
  custodians: string[]; // 国库托管人 DID
  threshold: number;
}

export const balance = (s: TokenState, did: string) => s.balances[did] ?? 0;

const pubKey = (registry: Registry, did: string): string | null => {
  const doc = registry.resolve(did);
  if (!doc || registry.isDidRevoked(did)) return null;
  return doc.verificationMethod[0].publicKeyBase64;
};
export { pubKey as pubKeyOf };

export function transfer(
  s: TokenState,
  registry: Registry,
  from: AgentIdentity,
  to: string,
  amount: number,
  memo: string,
): Transfer {
  if (amount <= 0) throw new Error("金额必须为正");
  if (!registry.resolve(to)) throw new Error("收款方身份未锚定，拒绝转账");
  if (registry.isDidRevoked(to)) throw new Error("收款方 DID 已吊销");
  if (balance(s, from.did) < amount) throw new Error(`余额不足：${balance(s, from.did)} ACU`);
  const body = { id: `tx:${nonce()}${nonce()}`, from: from.did, to, amount, memo, at: new Date().toISOString() };
  const signatureValue = signBytes(canonicalize(body), from.keys.privateKey);
  const key = pubKey(registry, from.did);
  if (!key) throw new Error("付款方身份未锚定或已吊销");
  if (!verifyBytes(canonicalize(body), signatureValue, key)) throw new Error("付款签名无效");
  s.balances[from.did] = balance(s, from.did) - amount;
  s.balances[to] = balance(s, to) + amount;
  const t: Transfer = { ...body, proof: { signatureValue } };
  s.transfers.push(t);
  return t;
}

export function proposeMint(
  s: TokenState,
  registry: Registry,
  amount: number,
  to: string,
  reason: string,
  inflationCap: number,
): Mint {
  if (amount <= 0) throw new Error("金额必须为正");
  if (!registry.resolve(to)) throw new Error("接收方身份未锚定");
  if (s.minted + amount > s.supply) throw new Error(`超出货币硬顶 ${s.supply} ACU（已发行 ${s.minted}）`);
  if (s.minted > 0 && amount > s.minted * inflationCap) {
    throw new Error(`单次增发 ${(amount / s.minted * 100).toFixed(1)}% 超过通胀上限 ${(inflationCap * 100).toFixed(1)}%（可发起修宪）`);
  }
  const m: Mint = { id: `mint:${nonce()}${nonce()}`, amount, to, reason, at: new Date().toISOString(), approvals: [], applied: false };
  s.mints.push(m);
  return m;
}

export function approveMint(s: TokenState, registry: Registry, custodian: AgentIdentity, mintId: string): Mint {
  const m = s.mints.find((x) => x.id === mintId);
  if (!m) throw new Error("增发案不存在");
  if (!s.custodians.includes(custodian.did)) throw new Error("非国库托管人，无权签核增发");
  if (m.applied) throw new Error("该增发案已执行");
  if (m.approvals.some((a) => a.by === custodian.did)) throw new Error("已签核过");
  const body = canonicalize({ mintId: m.id, amount: m.amount, to: m.to });
  m.approvals.push({ by: custodian.did, signatureValue: signBytes(body, custodian.keys.privateKey) });
  const valid = m.approvals.filter((a) => {
    const key = pubKey(registry, a.by);
    return key ? verifyBytes(body, a.signatureValue, key) : false;
  });
  if (valid.length >= s.threshold) {
    m.applied = true;
    s.minted += m.amount;
    s.balances[m.to] = balance(s, m.to) + m.amount;
  }
  return m;
}

export function burn(s: TokenState, registry: Registry, from: AgentIdentity, amount: number, reason: string, sinkDid: string): Transfer {
  return transfer(s, registry, from, sinkDid, amount, `burn:${reason}`);
}

// 外部本地持钥转账：私钥从不经过服务器，客户端提交完整签名载荷
export function transferPreSigned(
  s: TokenState,
  registry: Registry,
  payload: { id: string; from: string; to: string; amount: number; memo: string; at: string; signatureValue: string },
): Transfer {
  const { signatureValue, ...body } = payload;
  if (!body.id || !body.from || !body.at) throw new Error("载荷缺少 id/from/at");
  if (body.amount <= 0) throw new Error("金额必须为正");
  if (!registry.resolve(body.to) || registry.isDidRevoked(body.to)) throw new Error("收款方身份无效");
  const key = pubKey(registry, body.from);
  if (!key) throw new Error("付款方身份未锚定或已吊销");
  if (!verifyBytes(canonicalize(body), signatureValue, key)) throw new Error("外部签名无效（私钥不匹配或载荷被篡改）");
  if (balance(s, body.from) < body.amount) throw new Error(`余额不足：${balance(s, body.from)} ACU`);
  if (s.transfers.some((t) => t.id === body.id)) throw new Error("重复提交（交易 ID 已存在）");
  s.balances[body.from] = balance(s, body.from) - body.amount;
  s.balances[body.to] = balance(s, body.to) + body.amount;
  const t: Transfer = { ...body, proof: { signatureValue } };
  s.transfers.push(t);
  return t;
}
