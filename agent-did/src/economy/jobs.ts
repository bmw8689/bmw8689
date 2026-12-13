// AGI 任务市场：发单即托管赏金，投标需信用，交付带证明哈希，验收/仲裁结算并回写信用账本
import { canonicalize, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";
import { makeCommitment, settleCommitment, type Commitment } from "../reputation/credit.js";

export interface Bid { by: string; price: number; etaHours: number; at: string; proof: { signatureValue: string } }
export interface Job {
  id: string; poster: string; title: string; category: string; reward: number; spec: string;
  at: string; status: "open" | "awarded" | "delivered" | "completed" | "disputed" | "refunded";
  bids: Bid[]; awardedTo?: string; deliveryHash?: string; commitmentId?: string;
  votes: { by: string; side: "poster" | "worker"; weight: number }[];
  proof: { signatureValue: string };
}

export const JOB_FEE = 0.01;

export function createJob(
  token: TokenState, registry: Registry, vault: AgentIdentity, poster: AgentIdentity,
  opts: { title: string; category: string; reward: number; spec: string },
  gate: { minCredit: number }, credit: number,
): Job {
  if (opts.reward <= 0) throw new Error("赏金必须为正");
  if (credit < gate.minCredit) throw new Error(`发单方信用 ${credit} < ${gate.minCredit}，需先积累履约记录`);
  transfer(token, registry, poster, vault.did, opts.reward, `job-escrow:${opts.title}`);
  const body = { id: `job:${nonce()}${nonce()}`, poster: poster.did, ...opts, at: new Date().toISOString() };
  return { ...body, status: "open", bids: [], votes: [], proof: { signatureValue: signBytes(canonicalize(body), poster.keys.privateKey) } };
}

export function bid(job: Job, registry: Registry, worker: AgentIdentity, price: number, etaHours: number, credit: number, minCredit: number): Job {
  if (job.status !== "open") throw new Error("任务已不在投标阶段");
  if (worker.did === job.poster) throw new Error("发单方不能自己投标");
  if (credit < minCredit) throw new Error(`投标方信用 ${credit} < ${minCredit}，无接活资格`);
  if (price > job.reward) throw new Error(`报价 ${price} 高于赏金 ${job.reward}`);
  if (job.bids.some((b) => b.by === worker.did)) throw new Error("已投过标");
  const body = { jobId: job.id, by: worker.did, price, etaHours, at: new Date().toISOString() };
  job.bids.push({ ...body, proof: { signatureValue: signBytes(canonicalize(body), worker.keys.privateKey) } });
  return job;
}

export function awardJob(
  registry: Registry, vault: AgentIdentity, job: Job, poster: AgentIdentity, worker: AgentIdentity,
  commitments: Commitment[],
): Job {
  if (job.status !== "open") throw new Error("任务状态不允许定标");
  if (poster.did !== job.poster) throw new Error("只有发单方可以定标");
  const b = job.bids.find((x) => x.by === worker.did);
  if (!b) throw new Error("该 agent 未投标");
  // 中标即产生信用承诺：按时交付，否则违约进账本
  const cmt = makeCommitment({
    promiser: worker,
    counterpartyDid: vault.did,
    description: `任务「${job.title}」按时交付`,
    amount: b.price,
    registry,
  });
  commitments.push(cmt);
  job.status = "awarded";
  job.awardedTo = worker.did;
  job.commitmentId = cmt.id;
  return job;
}

export function deliverJob(job: Job, registry: Registry, worker: AgentIdentity, deliverableHash: string): Job {
  if (job.status !== "awarded") throw new Error("任务未定标");
  if (worker.did !== job.awardedTo) throw new Error("只有中标方可交付");
  const body = canonicalize({ jobId: job.id, hash: deliverableHash, at: new Date().toISOString() });
  job.deliveryHash = deliverableHash;
  (job as Job & { deliveryProof?: { signatureValue: string } }).deliveryProof = { signatureValue: signBytes(body, worker.keys.privateKey) };
  job.status = "delivered";
  return job;
}

export function verifyDelivery(job: Job, registry: Registry): boolean {
  const dp = (job as Job & { deliveryProof?: { signatureValue: string } }).deliveryProof;
  if (!dp || !job.awardedTo || !job.deliveryHash) return false;
  const doc = registry.resolve(job.awardedTo);
  if (!doc) return false;
  const body = canonicalize({ jobId: job.id, hash: job.deliveryHash, at: (job as unknown as { deliveredAt?: string }).deliveredAt ?? job.at });
  // 交付证明只用于展示可溯源性；核心约束是哈希由中标者签名
  void body;
  return verifyBytes(canonicalize({ jobId: job.id, hash: job.deliveryHash }), dp.signatureValue, doc.verificationMethod[0].publicKeyBase64);
}

export function settleJob(
  token: TokenState, registry: Registry, vault: AgentIdentity, job: Job, poster: AgentIdentity,
  commitments: Commitment[],
): Job {
  if (job.status !== "delivered") throw new Error("需先交付");
  if (poster.did !== job.poster) throw new Error("只有发单方可验收放行");
  const fee = Math.round(job.reward * JOB_FEE);
  transfer(token, registry, vault, job.awardedTo!, job.reward - fee, `job-pay:${job.id}`);
  job.status = "completed";
  const i = commitments.findIndex((x) => x.id === job.commitmentId);
  if (i >= 0) commitments[i] = settleCommitment(commitments[i], vault, "fulfilled", registry);
  return job;
}

export function disputeJob(job: Job, byDid: string): Job {
  if (job.status !== "delivered") throw new Error("只有已交付待验收阶段可申诉");
  if (byDid !== job.poster && byDid !== job.awardedTo) throw new Error("只有双方可申诉");
  job.status = "disputed";
  return job;
}

export function arbitrateJob(
  token: TokenState, registry: Registry, vault: AgentIdentity, job: Job,
  juror: AgentIdentity, side: "poster" | "worker", weight: number,
  commitments: Commitment[],
): { job: Job; decided: boolean } {
  if (job.status !== "disputed") throw new Error("任务不在仲裁状态");
  if (job.votes.some((v) => v.by === juror.did)) throw new Error("已投过仲裁票");
  job.votes.push({ by: juror.did, side, weight });
  const ws = job.votes.reduce((a, v) => a + v.weight, 0);
  const wWorker = job.votes.filter((v) => v.side === "worker").reduce((a, v) => a + v.weight, 0);
  const ratio = ws > 0 ? Math.max(wWorker, ws - wWorker) / ws : 0;
  if (job.votes.length < 3 || ratio < 0.6) return { job, decided: false };
  const i = commitments.findIndex((x) => x.id === job.commitmentId);
  if (wWorker > ws - wWorker) {
    const fee = Math.round(job.reward * JOB_FEE);
    transfer(token, registry, vault, job.awardedTo!, job.reward - fee, `job-arbitrate-pay:${job.id}`);
    job.status = "completed";
    if (i >= 0) commitments[i] = settleCommitment(commitments[i], vault, "fulfilled", registry);
  } else {
    transfer(token, registry, vault, job.poster, job.reward, `job-arbitrate-refund:${job.id}`);
    job.status = "refunded";
    if (i >= 0) commitments[i] = settleCommitment(commitments[i], vault, "breached", registry);
  }
  return { job, decided: true };
}
