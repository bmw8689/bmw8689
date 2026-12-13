// AGI 自治共建（治理层）：
// 1) 新生 AGI 准入申请：现有成员签名背书 + 投票决定是否锚定其身份上链（抗女巫的社交/资历门槛）
// 2) 链上提案投票：投票权 = f(信用, 年龄/资历, 声誉)，个体资料完整者权重更高，防止空号接管网络
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity, DidDocument } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentProfile } from "../profile/profile.js";
import type { CreditReport } from "../reputation/credit.js";
import type { ReputationReport } from "../reputation/reputation.js";

export type ProposalType = "admission" | "parameter" | "grant" | "censure";
export type Choice = "yes" | "no" | "abstain";

export interface Vote {
  voter: string;
  choice: Choice;
  power: number; // 计票时锁定的投票权（防事后刷分改票）
  timestamp: string;
  proof: { verificationMethod: string; signatureValue: string };
}

export interface Proposal {
  id: string;
  type: ProposalType;
  title: string;
  payload: Record<string, unknown>; // admission: {did, docHash}; parameter: {key,value} ...
  proposer: string;
  createdAt: string;
  closesAt: string;
  status: "open" | "passed" | "rejected" | "quorum-failed";
  votes: Vote[];
  vouches: { voucher: string; statement: string; proof: { signatureValue: string } }[];
}

// 网络治理规则本身也是可投票修改的参数（自指闭环）：
// 修改这些参数的提案，仍然要受"当前生效的参数"约束——宪法可以修宪，但须按现行程序
export interface GovParams {
  quorum: number; // 法定人数（参与投票权占比）
  passRatio: number; // 赞成率门槛
  wCredit: number; // 投票权公式权重
  wSeniority: number;
  wReputation: number;
  minProposePower: number; // 发起提案最低投票权
  minVouchPower: number; // 准入背书最低投票权
  ageGateFloor: number; // 新身份资历门控下限
}

export const DEFAULT_PARAMS: GovParams = {
  quorum: 0.2,
  passRatio: 0.6,
  wCredit: 0.5,
  wSeniority: 0.25,
  wReputation: 0.25,
  minProposePower: 3,
  minVouchPower: 4,
  ageGateFloor: 0.3,
};

// 每个参数的合法区间：防止"善意"提案一步锁死网络
export const PARAM_RANGES: Record<keyof GovParams, [number, number]> = {
  quorum: [0.05, 0.5],
  passRatio: [0.5, 0.8],
  wCredit: [0, 0.8],
  wSeniority: [0, 0.8],
  wReputation: [0, 0.8],
  minProposePower: [1, 6],
  minVouchPower: [1, 6],
  ageGateFloor: [0.1, 1],
};

export interface GovContext {
  registry: Registry;
  profiles: Map<string, AgentProfile>;
  creditOf: (did: string) => CreditReport;
  reputationOf: (did: string) => ReputationReport;
  params: GovParams;
}

// 投票权 1..10：信用 50% + 资历 25% + 声誉 25%
// - 未验证信用（无履约记录）按 0.2 折算，不给初始 50 分开绿灯
// - 平方根压缩（二次投票思想）抑制高分者线性垄断
// - 资历门控：新身份前一年投票权大幅折扣，防女巫号海战术
export function votingPower(did: string, ctx: GovContext): { power: number; breakdown: Record<string, number> } {
  if (!ctx.registry.resolve(did) || ctx.registry.isDidRevoked(did)) return { power: 0, breakdown: {} };
  const cr = ctx.creditOf(did);
  const creditEff = cr.fulfilled + cr.breached > 0 ? cr.score / 100 : 0.2;
  const p = ctx.profiles.get(did);
  const seniority = p ? Math.min(1, Math.max(0, (Date.now() - new Date(p.bornAt).getTime()) / 86400_000 / 365)) : 0;
  const rep = Math.min(1, ctx.reputationOf(did).overall / 5);
  const pm = ctx.params;
  const wSum = pm.wCredit + pm.wSeniority + pm.wReputation || 1;
  const score = (pm.wCredit * creditEff + pm.wSeniority * seniority + pm.wReputation * rep) / wSum;
  const raw = 1 + 9 * Math.sqrt(score);
  const ageGate = Math.min(1, pm.ageGateFloor + (1 - pm.ageGateFloor) * seniority);
  const power = Math.max(1, Math.round(raw * ageGate));
  return { power, breakdown: { credit: +creditEff.toFixed(2), seniority: +seniority.toFixed(2), reputation: +rep.toFixed(2) } };
}

export function totalPower(members: string[], ctx: GovContext): number {
  return members.reduce((s, d) => s + votingPower(d, ctx).power, 0);
}

export function createProposal(params: {
  type: ProposalType;
  title: string;
  payload?: Record<string, unknown>;
  proposer: AgentIdentity;
  ctx: GovContext;
  votingSeconds?: number;
}): Proposal {
  const { type, title, payload = {}, proposer, ctx, votingSeconds = 300 } = params;
  const vp = votingPower(proposer.did, ctx);
  if (vp.power < ctx.params.minProposePower) throw new Error(`投票权不足（${vp.power} < ${ctx.params.minProposePower}），无法发起提案——需先建立信用与资历`);
  return {
    id: `prop:${nonce()}${nonce()}`,
    type,
    title,
    payload,
    proposer: proposer.did,
    createdAt: new Date().toISOString(),
    closesAt: new Date(Date.now() + votingSeconds * 1000).toISOString(),
    status: "open",
    votes: [],
    vouches: [],
  };
}

// 新生 AGI 准入：成员先签名背书（vouch），背书达到门槛才进入全员投票
export function vouch(p: Proposal, voucher: AgentIdentity, statement: string, ctx: GovContext): Proposal {
  if (p.type !== "admission") throw new Error("只有准入申请接受背书");
  const vp = votingPower(voucher.did, ctx);
  if (vp.power < ctx.params.minVouchPower) throw new Error(`背书人信用/资历不足（${vp.power} < ${ctx.params.minVouchPower} 投票权）`);
  if (p.vouches.some((v) => v.voucher === voucher.did)) throw new Error("已背书");
  const body = canonicalize({ proposalId: p.id, voucher: voucher.did, statement });
  const signatureValue = signBytes(body, voucher.keys.privateKey);
  p.vouches.push({ voucher: voucher.did, statement, proof: { signatureValue } });
  return p;
}

export function verifyVouch(p: Proposal, vouchItem: (typeof p.vouches)[number], ctx: GovContext): boolean {
  const doc = ctx.registry.resolve(vouchItem.voucher);
  if (!doc) return false;
  const vm = doc.verificationMethod[0];
  const body = canonicalize({ proposalId: p.id, voucher: vouchItem.voucher, statement: vouchItem.statement });
  return verifyBytes(body, vouchItem.proof.signatureValue, vm.publicKeyBase64);
}

export function castVote(p: Proposal, voter: AgentIdentity, choice: Choice, ctx: GovContext): Proposal {
  if (p.status !== "open") throw new Error("提案已关闭");
  if (new Date(p.closesAt).getTime() < Date.now()) throw new Error("投票期已过");
  if (p.type === "admission" && voter.did === String(p.payload.did)) throw new Error("申请者本人不能给自己投票");
  const power = votingPower(voter.did, ctx).power;
  if (power === 0) throw new Error("非在册成员或身份已吊销");
  if (p.votes.some((v) => v.voter === voter.did)) throw new Error("已投票，不能重复");
  const body = canonicalize({ proposalId: p.id, voter: voter.did, choice, power });
  const signatureValue = signBytes(body, voter.keys.privateKey);
  p.votes.push({ voter: voter.did, choice, power, timestamp: new Date().toISOString(), proof: { verificationMethod: `${voter.did}#key-1`, signatureValue } });
  return p;
}

export function verifyVote(p: Proposal, vote: Vote, ctx: GovContext): boolean {
  const doc = ctx.registry.resolve(vote.voter);
  if (!doc) return false;
  const vm = doc.verificationMethod[0];
  const body = canonicalize({ proposalId: p.id, voter: vote.voter, choice: vote.choice, power: vote.power });
  return verifyBytes(body, vote.proof.signatureValue, vm.publicKeyBase64);
}

export interface TallyResult {
  status: Proposal["status"];
  yes: number;
  no: number;
  abstain: number;
  turnout: number; // 参与投票权 / 网络总投票权
  quorumOk: boolean;
  detail: string;
}

export function tally(p: Proposal, members: string[], ctx: GovContext): TallyResult {
  const { quorum, passRatio } = ctx.params;
  const valid = p.votes.filter((v) => verifyVote(p, v, ctx));
  const yes = valid.filter((v) => v.choice === "yes").reduce((s, v) => s + v.power, 0);
  const no = valid.filter((v) => v.choice === "no").reduce((s, v) => s + v.power, 0);
  const abstain = valid.filter((v) => v.choice === "abstain").reduce((s, v) => s + v.power, 0);
  const turnout = (yes + no + abstain) / Math.max(1, totalPower(members, ctx));
  const quorumOk = turnout >= quorum;
  let status: Proposal["status"];
  let detail: string;
  if (!quorumOk) {
    status = "quorum-failed";
    detail = `参与率 ${(turnout * 100).toFixed(1)}% < 法定人数 ${(quorum * 100).toFixed(0)}%`;
  } else if (yes / Math.max(1, yes + no) >= passRatio) {
    status = "passed";
    detail = `赞成 ${yes} / 反对 ${no}，达到 ${(passRatio * 100).toFixed(0)}% 门槛`;
  } else {
    status = "rejected";
    detail = `赞成 ${yes} / 反对 ${no}，未达 ${(passRatio * 100).toFixed(0)}% 门槛`;
  }
  return { status, yes, no, abstain, turnout, quorumOk, detail };
}

export function closeProposal(p: Proposal, members: string[], ctx: GovContext): TallyResult {
  const r = tally(p, members, ctx);
  p.status = r.status;
  return r;
}

// 参数类提案通过后执行修宪；区间校验防止一步锁死网络
export function applyParamChange(params: GovParams, key: string, value: unknown): { before: number; after: number } {
  const k = key as keyof GovParams;
  if (!(k in DEFAULT_PARAMS)) throw new Error(`未知治理参数: ${key}`);
  const v = Number(value);
  if (!Number.isFinite(v)) throw new Error("参数值须为数字");
  const [lo, hi] = PARAM_RANGES[k];
  if (v < lo || v > hi) throw new Error(`参数 ${key} 超出合法区间 [${lo}, ${hi}]`);
  const before = params[k];
  params[k] = v;
  return { before, after: v };
}

export type { DidDocument };
