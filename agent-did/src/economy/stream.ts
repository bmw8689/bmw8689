// 流式支付：按秒计费的持续服务（用电/算力/带宽）。付款方预付进托管，按实际时长结算，剩余退回
import { nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";

export interface Stream {
  id: string; payer: string; payee: string; ratePerSec: number; cap: number;
  openedAt: string; closedAt?: string; paid?: number; refunded?: number; escrowed: number;
}

export function openStream(token: TokenState, registry: Registry, vault: AgentIdentity, payer: AgentIdentity, payeeDid: string, ratePerSec: number, cap: number): Stream {
  if (ratePerSec <= 0 || cap <= 0) throw new Error("费率与上限必须为正");
  if (!registry.resolve(payeeDid)) throw new Error("收款方身份未锚定");
  transfer(token, registry, payer, vault.did, cap, `stream-escrow:${nonce()}`);
  return { id: `st:${nonce()}${nonce()}`, payer: payer.did, payee: payeeDid, ratePerSec, cap, openedAt: new Date().toISOString(), escrowed: cap };
}

// 双方均可关闭：应付 = min(托管额, 费率 × 实际秒数)，多退少不补——托管模型下付款方无法赖账
export function closeStream(token: TokenState, registry: Registry, vault: AgentIdentity, st: Stream): Stream {
  if (st.closedAt) throw new Error("通道已关闭");
  const secs = Math.max(0, (Date.now() - new Date(st.openedAt).getTime()) / 1000);
  const paid = Math.min(st.escrowed, Math.round(st.ratePerSec * secs * 100) / 100);
  if (paid > 0) transfer(token, registry, vault, st.payee, paid, `stream-pay:${st.id}`);
  const refund = Math.round((st.escrowed - paid) * 100) / 100;
  if (refund > 0) transfer(token, registry, vault, st.payer, refund, `stream-refund:${st.id}`);
  st.closedAt = new Date().toISOString();
  st.paid = paid;
  st.refunded = refund;
  return st;
}
