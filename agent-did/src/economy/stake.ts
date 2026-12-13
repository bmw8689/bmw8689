// 质押：经济押金。用途①超额抵押解锁贷款 ②仲裁/违约被罚没 ③平台准入的抗女巫押金
import { nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";

export interface StakeState {
  stakes: Record<string, number>;
  unstakeReqs: { id: string; did: string; amount: number; claimAt: string }[];
  slashes: { id: string; did: string; amount: number; reason: string; at: string }[];
}
export const UNSTAKE_DELAY_MS = 60_000; // 演示用 60 秒；生产为数天（防快速撤押跑路）

export function stake(token: TokenState, registry: Registry, vault: AgentIdentity, agent: AgentIdentity, amount: number, s: StakeState): number {
  if (amount < 100) throw new Error("最低质押 100 ACU");
  transfer(token, registry, agent, vault.did, amount, `stake:${nonce()}`);
  s.stakes[agent.did] = (s.stakes[agent.did] ?? 0) + amount;
  return s.stakes[agent.did];
}

export function requestUnstake(s: StakeState, did: string, amount: number): { id: string; claimAt: string } {
  if ((s.stakes[did] ?? 0) < amount) throw new Error("质押余额不足");
  s.stakes[did] -= amount;
  const req = { id: `un:${nonce()}${nonce()}`, did, amount, claimAt: new Date(Date.now() + UNSTAKE_DELAY_MS).toISOString() };
  s.unstakeReqs.push(req);
  return req;
}

export function claimUnstake(token: TokenState, registry: Registry, vault: AgentIdentity, s: StakeState, reqId: string): number {
  const i = s.unstakeReqs.findIndex((x) => x.id === reqId);
  if (i < 0) throw new Error("赎回申请不存在");
  const r = s.unstakeReqs[i];
  if (Date.now() < new Date(r.claimAt).getTime()) throw new Error(`冷静期未到，${r.claimAt} 后可领取`);
  transfer(token, registry, vault, r.did, r.amount, `unstake:${r.id}`);
  s.unstakeReqs.splice(i, 1);
  return r.amount;
}

// 罚没：仲裁败诉/贷款违约时按比例扣押金，转入金库补偿对手方
export function slash(s: StakeState, did: string, amount: number, reason: string): number {
  const hit = Math.min(amount, s.stakes[did] ?? 0);
  if (hit <= 0) return 0;
  s.stakes[did] -= hit;
  s.slashes.push({ id: `sl:${nonce()}`, did, amount: hit, reason, at: new Date().toISOString() });
  return hit;
}
