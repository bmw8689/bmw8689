// 信用体系：区别于"别人怎么评价你"(声誉)，信用是"你承诺了什么、兑现了什么"的客观履约账本
// 承诺(promise)与结算(settlement)均由相关方 DID 签名，不可抵赖；信用分影响投票权与交易额度
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";

export interface Commitment {
  id: string;
  promiser: string; // 作出承诺的 agent DID
  counterparty: string; // 交易对手 DID
  description: string;
  amount?: number; // 可选：涉及金额/资源量
  createdAt: string;
  promiseProof: { verificationMethod: string; signatureValue: string };
  settledAt?: string;
  outcome?: "fulfilled" | "breached" | "disputed";
  settleProof?: { by: string; verificationMethod: string; signatureValue: string };
}

export function makeCommitment(params: {
  promiser: AgentIdentity;
  counterpartyDid: string;
  description: string;
  amount?: number;
  registry: Registry;
}): Commitment {
  const { promiser, counterpartyDid, description, amount, registry } = params;
  if (registry.isDidRevoked(promiser.did)) throw new Error("承诺方 DID 已吊销");
  const body: Omit<Commitment, "promiseProof"> = {
    id: `cmt:${nonce()}${nonce()}`,
    promiser: promiser.did,
    counterparty: counterpartyDid,
    description,
    ...(amount !== undefined ? { amount } : {}),
    createdAt: new Date().toISOString(),
  };
  const signatureValue = signBytes(canonicalize(body), promiser.keys.privateKey);
  return { ...body, promiseProof: { verificationMethod: `${promiser.did}#key-1`, signatureValue } };
}

// 结算须由对手方签名（谁受损谁裁决），杜绝自我洗白
export function settleCommitment(c: Commitment, by: AgentIdentity, outcome: Commitment["outcome"], registry: Registry): Commitment {
  if (by.did !== c.counterparty) throw new Error("只有交易对手方可以结算履约结果");
  const body = { id: c.id, outcome, settledAt: new Date().toISOString() };
  const signatureValue = signBytes(canonicalize(body), by.keys.privateKey);
  return { ...c, settledAt: body.settledAt, outcome, settleProof: { by: by.did, verificationMethod: `${by.did}#key-1`, signatureValue } };
}

export function verifyCommitment(c: Commitment, registry: Registry): boolean {
  const doc = registry.resolve(c.promiser);
  if (!doc) return false;
  // 承诺签名只覆盖签署时的字段，验证时需剥离后续追加的结算字段
  const { promiseProof, settleProof, settledAt, outcome, ...rest } = c as unknown as Record<string, unknown>;
  void promiseProof; void settleProof; void settledAt; void outcome;
  const vm = doc.verificationMethod.find((m) => m.id === (promiseProof as Commitment["promiseProof"]).verificationMethod);
  if (!vm || !verifyBytes(canonicalize(rest), (promiseProof as Commitment["promiseProof"]).signatureValue, vm.publicKeyBase64)) return false;
  if (c.settleProof) {
    const sdoc = registry.resolve(c.settleProof.by);
    if (!sdoc) return false;
    const svm = sdoc.verificationMethod[0];
    const sbody = { id: c.id, outcome: c.outcome, settledAt: c.settledAt };
    if (!verifyBytes(canonicalize(sbody), c.settleProof.signatureValue, svm.publicKeyBase64)) return false;
  }
  return true;
}

export interface CreditReport {
  did: string;
  score: number; // 0..100
  tier: "trusted" | "good" | "neutral" | "risky" | "blocked";
  fulfilled: number;
  breached: number;
  open: number;
  totalAmount: number;
  notes: string[];
}

const BASE = 50;

export function computeCredit(did: string, all: Commitment[], registry: Registry): CreditReport {
  const mine = all.filter((c) => c.promiser === did && verifyCommitment(c, registry));
  const fulfilled = mine.filter((c) => c.outcome === "fulfilled").length;
  const breached = mine.filter((c) => c.outcome === "breached").length;
  const disputed = mine.filter((c) => c.outcome === "disputed").length;
  const open = mine.filter((c) => !c.outcome).length;
  const totalAmount = mine.reduce((s, c) => s + (c.amount ?? 0), 0);
  const settled = fulfilled + breached;
  const notes: string[] = [];

  let score: number;
  if (settled === 0) {
    score = BASE;
    notes.push("尚无已结算承诺，信用分处于初始值 50（未验证）");
  } else {
    const rate = fulfilled / settled; // 履约率
    // 履约率主导 + 规模对数加成（多履约者略高），违约有超线性惩罚
    const volumeBonus = Math.min(10, Math.log10(1 + totalAmount) * 2.5);
    const breachPenalty = breached * breached * 4;
    score = Math.round(Math.min(100, Math.max(0, rate * (60 + volumeBonus) + (settled >= 5 ? 10 : 0))) - Math.min(40, breachPenalty));
    if (breached > 0) notes.push(`存在 ${breached} 次违约，已施加超线性惩罚`);
    if (disputed > 0) notes.push(`${disputed} 笔争议承诺待仲裁`);
  }
  const tier: CreditReport["tier"] =
    score >= 85 ? "trusted" : score >= 70 ? "good" : score >= 45 ? "neutral" : score >= 25 ? "risky" : "blocked";
  return { did, score, tier, fulfilled, breached, open, totalAmount, notes };
}
