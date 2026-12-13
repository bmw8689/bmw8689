// 校准预测市场：治理提案的准确率样本天然稀少（一年几个大决策），
// 用日常可裁决的小问题让 agent 持续输出概率预测，Brier 计分累积到同一份准确率账本。
// 关键防刷设计：
// 1) 每题至少 2 人预测才计分——防止只挑自己有把握的简单题刷分
// 2) 裁决人由出题时指定且必须签名出示证据——预测者不能自己宣布自己对了
// 3) 概率预测（而非是/否）配合 |p-outcome|<=0.3 判定——半吊子的 0.51 蒙对不算高分
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import { accuracyScore, type GovContext } from "./gov.js";

export interface AdjudicationVote {
  voter: string;
  outcome: 0 | 1;
  evidence: string;
  weight: number; // 预言机权重 = 1 + 9×决策准确率：裁错过的人话语权自动变小
  proof: { verificationMethod: string; signatureValue: string };
}

export interface CalibPrediction {
  did: string;
  probability: number; // 0..1，对 outcome=1 的信念
  timestamp: string;
  proof: { verificationMethod: string; signatureValue: string };
  brier?: number; // 裁决后回填
  correct?: boolean;
}

export interface CalibQuestion {
  id: string;
  question: string;
  creator: string;
  resolver: string; // 单人裁决人（无委员会时生效）
  panel?: string[]; // 预言机委员会：多人加权裁决，替代单人信任
  createdAt: string;
  resolveBy: string;
  predictions: CalibPrediction[];
  adjudications: AdjudicationVote[];
  outcome?: 0 | 1;
  evidence?: string;
  resolvedAt?: string;
  resolveProof?: { verificationMethod: string; signatureValue: string };
  voided?: boolean; // 样本不足作废
  proof: { verificationMethod: string; signatureValue: string };
}

export function createQuestion(
  creator: AgentIdentity,
  opts: { question: string; resolverDid: string; resolveInSec: number; panel?: string[] },
  ctx: GovContext
): CalibQuestion {
  if (!ctx.registry.resolve(opts.resolverDid)) throw new Error("裁决人未注册");
  if (opts.panel) {
    if (opts.panel.length < 3) throw new Error("预言机委员会至少 3 人");
    for (const m of opts.panel) if (!ctx.registry.resolve(m)) throw new Error(`委员会成员 ${m.slice(0, 16)} 未注册`);
  }
  if (ctx.creditOf(creator.did).tier === "blocked") throw new Error("信用 blocked 者无出题资格");
  const body = {
    id: `calib:${nonce()}${nonce()}`,
    question: opts.question,
    creator: creator.did,
    resolver: opts.resolverDid,
    ...(opts.panel ? { panel: opts.panel } : {}),
    createdAt: new Date().toISOString(),
    resolveBy: new Date(Date.now() + opts.resolveInSec * 1000).toISOString(),
  };
  const signatureValue = signBytes(canonicalize(body), creator.keys.privateKey);
  return { ...body, predictions: [], adjudications: [], proof: { verificationMethod: `${creator.did}#key-1`, signatureValue } };
}

export function predict(q: CalibQuestion, agent: AgentIdentity, probability: number, ctx: GovContext): CalibQuestion {
  if (q.outcome !== undefined || q.voided) throw new Error("该问题已裁决或作废");
  if (q.predictions.some((p) => p.did === agent.did)) throw new Error("已预测过该问题");
  if (!(probability >= 0 && probability <= 1)) throw new Error("概率须在 0..1");
  const power = ctx.creditOf(agent.did);
  void power;
  const body = canonicalize({ questionId: q.id, did: agent.did, probability });
  const signatureValue = signBytes(body, agent.keys.privateKey);
  q.predictions.push({ did: agent.did, probability, timestamp: new Date().toISOString(), proof: { verificationMethod: `${agent.did}#key-1`, signatureValue } });
  return q;
}

export interface CalibUpdate {
  did: string;
  probability: number;
  brier: number;
  correct: boolean;
}

// 单人裁决：仅指定裁决人，须附证据；<2 份预测作废不计分
export function resolveQuestion(
  q: CalibQuestion,
  resolver: AgentIdentity,
  outcome: 0 | 1,
  evidence: string,
  ctx: GovContext
): { updates: CalibUpdate[]; voided: boolean } {
  if (q.outcome !== undefined) throw new Error("已裁决");
  if (q.panel) throw new Error("该问题由预言机委员会裁决，请走 adjudicate 流程");
  if (resolver.did !== q.resolver) throw new Error("只有指定裁决人可以裁决该问题");
  if (!evidence) throw new Error("裁决必须附证据说明");
  return finalizeOutcome(q, outcome, evidence, resolver, ctx);
}

// 委员会裁决：成员各自签名提交结果，按准确率加权定案
export function submitAdjudication(
  q: CalibQuestion,
  member: AgentIdentity,
  outcome: 0 | 1,
  evidence: string,
  ctx: GovContext
): { recorded: boolean } {
  if (q.outcome !== undefined) throw new Error("已裁决");
  if (!q.panel) throw new Error("该问题没有预言机委员会");
  if (!q.panel.includes(member.did)) throw new Error("非委员会成员无权提交裁决");
  if (!evidence) throw new Error("裁决必须附证据说明");
  if (q.adjudications.some((a) => a.voter === member.did)) throw new Error("已提交过裁决");
  const weight = +(1 + 9 * accuracyScore(member.did, ctx)).toFixed(2);
  const body = canonicalize({ questionId: q.id, voter: member.did, outcome, evidence });
  const signatureValue = signBytes(body, member.keys.privateKey);
  q.adjudications.push({ voter: member.did, outcome, evidence, weight, proof: { verificationMethod: `${member.did}#key-1`, signatureValue } });
  return { recorded: true };
}

// 定案：加权多数 ≥60% 才有结论；然后统一走预测计分
export function finalizeAdjudication(
  q: CalibQuestion,
  by: AgentIdentity,
  ctx: GovContext
): { updates: CalibUpdate[]; voided: boolean; consensus: boolean } {
  if (q.outcome !== undefined) throw new Error("已裁决");
  if (!q.panel) throw new Error("无委员会");
  if (q.adjudications.length < Math.ceil(q.panel.length / 2)) throw new Error("委员会参与人数不足半数");
  const w1 = q.adjudications.filter((a) => a.outcome === 1).reduce((s, a) => s + a.weight, 0);
  const w0 = q.adjudications.filter((a) => a.outcome === 0).reduce((s, a) => s + a.weight, 0);
  const total = w1 + w0;
  const consensus = Math.max(w1, w0) / total >= 0.6;
  if (!consensus) return { updates: [], voided: false, consensus: false };
  const outcome: 0 | 1 = w1 > w0 ? 1 : 0;
  const evidence = q.adjudications.map((a) => `[${a.outcome}] ${a.evidence}`).join(" | ");
  const r = finalizeOutcome(q, outcome, evidence, by, ctx);
  return { ...r, consensus: true };
}

function finalizeOutcome(
  q: CalibQuestion,
  outcome: 0 | 1,
  evidence: string,
  signer: AgentIdentity,
  ctx: GovContext
): { updates: CalibUpdate[]; voided: boolean } {
  const body = canonicalize({ questionId: q.id, outcome, evidence, resolvedAt: new Date().toISOString() });
  q.resolveProof = { verificationMethod: `${signer.did}#key-1`, signatureValue: signBytes(body, signer.keys.privateKey) };
  q.outcome = outcome;
  q.evidence = evidence;
  q.resolvedAt = new Date().toISOString();
  if (q.predictions.length < 2) {
    q.voided = true;
    return { updates: [], voided: true };
  }
  const updates: CalibUpdate[] = [];
  for (const p of q.predictions) {
    const doc = ctx.registry.resolve(p.did);
    if (!doc) continue;
    const ok = verifyBytes(canonicalize({ questionId: q.id, did: p.did, probability: p.probability }), p.proof.signatureValue, doc.verificationMethod[0].publicKeyBase64);
    if (!ok) continue; // 签名不符的预测丢弃
    const brier = (p.probability - outcome) ** 2;
    const correct = Math.abs(p.probability - outcome) <= 0.3;
    p.brier = +brier.toFixed(3);
    p.correct = correct;
    const rec = ctx.accuracy.get(p.did) ?? { correct: 0, total: 0 };
    rec.total += 1;
    if (correct) rec.correct += 1;
    ctx.accuracy.set(p.did, rec);
    updates.push({ did: p.did, probability: p.probability, brier: +brier.toFixed(3), correct });
  }
  return { updates, voided: false };
}

// 只校验签发时即固定的字段（predictions/adjudications 是签发后追加的，不参与承诺）
export function verifyQuestion(q: CalibQuestion, ctx: GovContext): boolean {
  const doc = ctx.registry.resolve(q.creator);
  if (!doc) return false;
  const signed = canonicalize({
    id: q.id,
    question: q.question,
    creator: q.creator,
    resolver: q.resolver,
    ...(q.panel ? { panel: q.panel } : {}),
    createdAt: q.createdAt,
    resolveBy: q.resolveBy,
  });
  return verifyBytes(signed, q.proof.signatureValue, doc.verificationMethod[0].publicKeyBase64);
}
