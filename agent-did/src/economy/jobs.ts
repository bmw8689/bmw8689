// AGI 任务市场：发单即托管赏金，投标需信用，交付带证明哈希，验收/仲裁结算并回写信用账本
// External* 系列：agent 私钥本地自持（服务器无密钥），签名由客户端产出、服务器验签后采纳
import { canonicalize, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, transferPreSigned, pubKeyOf, type TokenState } from "./token.js";
import { makeCommitment, settleCommitment, type Commitment } from "../reputation/credit.js";

export interface Bid { by: string; price: number; etaHours: number; at: string; proof: { signatureValue: string }; commitment?: { id: string; description: string; amount: number; createdAt: string; signatureValue: string } }
export interface Job {
  id: string; poster: string; title: string; category: string; reward: number; spec: string;
  at: string; status: "open" | "awarded" | "delivered" | "completed" | "disputed" | "refunded";
  bids: Bid[]; awardedTo?: string; deliveryHash?: string; commitmentId?: string; escrow?: string;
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
  return { ...body, escrow: vault.did, status: "open", bids: [], votes: [], proof: { signatureValue: signBytes(canonicalize(body), poster.keys.privateKey) } };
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
  const body = canonicalize({ jobId: job.id, hash: deliverableHash });
  job.deliveryHash = deliverableHash;
  (job as Job & { deliveryProof?: { signatureValue: string } }).deliveryProof = { signatureValue: signBytes(body, worker.keys.privateKey) };
  (job as unknown as { deliveredAt?: string }).deliveredAt = new Date().toISOString();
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

// ---------- 外部持钥路径：服务器只见签名，永不见私钥 ----------

function requireKey(registry: Registry, did: string): string {
  const key = pubKeyOf(registry, did);
  if (!key) throw new Error("该 DID 未锚定或已吊销，无法验签");
  return key;
}

export function createJobExternal(
  token: TokenState, registry: Registry, vault: AgentIdentity, posterDid: string,
  payload: {
    job: { id: string; title: string; category: string; reward: number; spec: string; at: string; signatureValue: string };
    tx: { id: string; at: string; signatureValue: string };
  },
  existingTaskIds: string[], existingTransferIds: string[],
  gate: { minCredit: number }, credit: number,
): Job {
  const { job, tx } = payload;
  if (job.reward <= 0) throw new Error("赏金必须为正");
  if (credit < gate.minCredit) throw new Error(`发单方信用 ${credit} < ${gate.minCredit}，需先积累履约记录`);
  if (existingTaskIds.includes(job.id)) throw new Error("重复提交（任务 ID 已存在）");
  const body = { id: job.id, poster: posterDid, title: job.title, category: job.category, reward: job.reward, spec: job.spec, at: job.at };
  if (!verifyBytes(canonicalize(body), job.signatureValue, requireKey(registry, posterDid))) throw new Error("发单签名无效");
  // 托管转账由客户端预签，memo 必须与签名一致
  if (existingTransferIds.includes(tx.id)) throw new Error("重复提交（转账 ID 已存在）");
  transferPreSigned(token, registry, {
    id: tx.id, from: posterDid, to: vault.did, amount: job.reward,
    memo: `job-escrow:${job.title}`, at: tx.at, signatureValue: tx.signatureValue,
  });
  return { ...body, escrow: vault.did, status: "open", bids: [], votes: [], proof: { signatureValue: job.signatureValue } };
}

export function bidExternal(
  job: Job, registry: Registry,
  payload: {
    jobId: string; by: string; price: number; etaHours: number; at: string; signatureValue: string;
    commitment?: { id: string; promiser: string; counterparty: string; description: string; amount: number; createdAt: string; signatureValue: string };
  },
  credit: number, minCredit: number,
): Job {
  if (job.status !== "open") throw new Error("任务已不在投标阶段");
  if (payload.by === job.poster) throw new Error("发单方不能自己投标");
  if (credit < minCredit) throw new Error(`投标方信用 ${credit} < ${minCredit}，无接活资格`);
  if (payload.price > job.reward) throw new Error(`报价 ${payload.price} 高于赏金 ${job.reward}`);
  if (job.bids.some((b) => b.by === payload.by)) throw new Error("已投过标");
  const body = { jobId: payload.jobId, by: payload.by, price: payload.price, etaHours: payload.etaHours, at: payload.at };
  if (!verifyBytes(canonicalize(body), payload.signatureValue, requireKey(registry, payload.by))) throw new Error("投标签名无效");
  let commitment: Bid["commitment"];
  if (payload.commitment) {
    // 预签履约承诺与投标绑定：定标时发单方直接引用，worker 私钥全程不出机器
    const c = payload.commitment;
    if (c.promiser !== payload.by || c.counterparty !== job.escrow || c.amount !== payload.price)
      throw new Error("预签承诺与投标不匹配（promiser/托管账户/金额）");
    const cbody = { id: c.id, promiser: c.promiser, counterparty: c.counterparty, description: c.description, amount: c.amount, createdAt: c.createdAt };
    if (!verifyBytes(canonicalize(cbody), c.signatureValue, requireKey(registry, payload.by))) throw new Error("预签承诺签名无效");
    commitment = c;
  }
  job.bids.push({ ...body, proof: { signatureValue: payload.signatureValue }, commitment });
  return job;
}

// 定标时中标承诺须由 worker 私钥签署；外部 worker 由客户端预签承诺体
export function awardExternal(
  registry: Registry, vault: { did: string }, job: Job, posterDid: string, workerDid: string,
  cmt: { id: string; description: string; amount: number; createdAt: string; signatureValue: string },
  commitments: Commitment[],
): Job {
  if (job.status !== "open") throw new Error("任务状态不允许定标");
  if (posterDid !== job.poster) throw new Error("只有发单方可以定标");
  if (!job.bids.some((x) => x.by === workerDid)) throw new Error("该 agent 未投标");
  if (commitments.some((c) => c.id === cmt.id)) throw new Error("重复提交（承诺 ID 已存在）");
  const body = { id: cmt.id, promiser: workerDid, counterparty: vault.did, description: cmt.description, amount: cmt.amount, createdAt: cmt.createdAt };
  if (!verifyBytes(canonicalize(body), cmt.signatureValue, requireKey(registry, workerDid))) throw new Error("中标承诺签名无效（须由 worker 本地签署）");
  commitments.push({ ...body, promiseProof: { verificationMethod: `${workerDid}#key-1`, signatureValue: cmt.signatureValue } });
  job.status = "awarded";
  job.awardedTo = workerDid;
  job.commitmentId = body.id;
  return job;
}

export function deliverExternal(
  job: Job, registry: Registry, workerDid: string,
  payload: { hash: string; signatureValue: string },
): Job {
  if (job.status !== "awarded") throw new Error("任务未定标");
  if (workerDid !== job.awardedTo) throw new Error("只有中标方可交付");
  const body = canonicalize({ jobId: job.id, hash: payload.hash });
  if (!verifyBytes(body, payload.signatureValue, requireKey(registry, workerDid))) throw new Error("交付签名无效");
  job.deliveryHash = payload.hash;
  (job as Job & { deliveryProof?: { signatureValue: string } }).deliveryProof = { signatureValue: payload.signatureValue };
  (job as unknown as { deliveredAt?: string }).deliveredAt = new Date().toISOString();
  job.status = "delivered";
  return job;
}
