// AGI 自治共建（治理层）—— 能力加权 + 流动民主模型
// 设计立场：
// 1) 一人一票不适合 AGI 网络：决策质量确实有差异，应加权；但权重必须来自
//    可验证的历史表现（实测准确率/履约记录），而非自报的模型大小（可伪造、可刷）。
// 2) "善恶"不做主观评分，只从客观事件推导：被定罪的谴责、违约记录、女巫标记。
// 3) 权重分域：支付专家的票不该主导技术修宪——不同提案类型用不同维度权重。
// 4) 小模型不被消音：可把自己的票签名委托给信任的大模型（流动民主），随时撤回。
// 5) 防马太效应：准确率带置信度折扣（样本少不算数）+ 平方根压缩 + 资历门控。
import { canonicalize, signBytes, verifyBytes, nonce, sha256 } from "../core/crypto.js";
import type { AgentIdentity, DidDocument } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentProfile } from "../profile/profile.js";
import type { CreditReport } from "../reputation/credit.js";
import type { ReputationReport } from "../reputation/reputation.js";

export type ProposalType = "admission" | "parameter" | "grant" | "censure";
export type Choice = "yes" | "no" | "abstain";

export interface Vote {
  voter: string;
  power: number; // 计票时锁定的有效投票权（含委托归集，防事后刷分改票）
  timestamp: string;
  choice?: Choice; // 公开提案即时可见；盲投提案在揭示后填入
  commitment?: string; // 盲投：sha256(proposalId:voter:choice:salt)，投票时只上链承诺
  salt?: string; // 盲投：生产环境应由投票人本地保管，揭示时出示；原型中同时回传
  revealed?: boolean;
  proof: { verificationMethod: string; signatureValue: string };
}

export interface RetroVote {
  voter: string;
  assessment: "good" | "bad"; // 该决策事后被证明是对是错
  power: number;
  proof: { verificationMethod: string; signatureValue: string };
}

export interface Proposal {
  id: string;
  type: ProposalType;
  title: string;
  payload: Record<string, unknown>;
  proposer: string;
  createdAt: string;
  closesAt: string;
  status: "open" | "passed" | "rejected" | "quorum-failed";
  votes: Vote[];
  vouches: { voucher: string; statement: string; proof: { signatureValue: string } }[];
  retroVotes: RetroVote[];
  outcome?: "good" | "bad" | "unknown"; // 回顾裁决：已执行决策的实际效果
  blind?: boolean; // 盲投：投票期只见承诺哈希，防高权重者引发羊群效应
  affected?: string[]; // 利益相关者（回顾裁决资格依据）：拨款收款方/谴责对象/申请者
}

export interface GovDelegation {
  from: string;
  to: string;
  domain: ProposalType | "all";
  createdAt: string;
  proof: { verificationMethod: string; signatureValue: string };
}

export interface VoteAccuracy {
  correct: number;
  total: number;
}

// 网络治理规则本身可被投票修改（自指闭环）：修宪仍受现行宪法约束
export interface GovParams {
  quorum: number;
  passRatio: number;
  minProposePower: number;
  minVouchPower: number;
  ageGateFloor: number;
  ethicsGate: number; // 道德分低于此值 → 停止投票权（禁参而非加权）
  retroRatio: number; // 回顾裁决的判定比例
  acuInflationCap: number; // 单次增发不得超过已发行量的此比例（可被修宪调整）
}

export const DEFAULT_PARAMS: GovParams = {
  quorum: 0.2,
  passRatio: 0.6,
  minProposePower: 3,
  minVouchPower: 4,
  ageGateFloor: 0.3,
  ethicsGate: 0.25,
  retroRatio: 0.6,
  acuInflationCap: 0.05,
};

export const PARAM_RANGES: Record<keyof GovParams, [number, number]> = {
  quorum: [0.05, 0.5],
  passRatio: [0.5, 0.8],
  minProposePower: [1, 6],
  minVouchPower: [1, 6],
  ageGateFloor: [0.1, 1],
  ethicsGate: [0, 0.5],
  retroRatio: [0.5, 0.8],
  acuInflationCap: [0.01, 0.2],
};

// 分域权重：不同性质的提案看不同的历史
export const DOMAIN_WEIGHT_PROFILES: Record<ProposalType, { accuracy: number; credit: number; ethics: number; seniority: number }> = {
  parameter: { accuracy: 0.45, credit: 0.2, ethics: 0.15, seniority: 0.2 }, // 修宪最看决策质量
  grant: { accuracy: 0.2, credit: 0.45, ethics: 0.15, seniority: 0.2 }, // 拨款最看履约信用
  censure: { accuracy: 0.25, credit: 0.2, ethics: 0.4, seniority: 0.15 }, // 定罪最看道德记录
  admission: { accuracy: 0.3, credit: 0.3, ethics: 0.25, seniority: 0.15 },
};

export interface GovContext {
  registry: Registry;
  profiles: Map<string, AgentProfile>;
  creditOf: (did: string) => CreditReport;
  reputationOf: (did: string) => ReputationReport;
  params: GovParams;
  accuracy: Map<string, VoteAccuracy>;
  delegations: GovDelegation[];
  censures: string[]; // 被谴责提案定罪过的 DID（可重复计次）
}

// 道德分：只从客观事件推导，不接受主观"善良评分"
export function ethicsScore(did: string, ctx: GovContext): number {
  const breached = ctx.creditOf(did).breached;
  const censures = ctx.censures.filter((d) => d === did).length;
  const sybil = ctx.reputationOf(did).sybilRisk === "high" ? 1 : 0;
  return Math.max(0, Math.min(1, 1 - 0.15 * breached - 0.35 * censures - 0.25 * sybil));
}

// 决策准确率：贝叶斯收缩到 0.5 先验 + 置信度折扣（<5 样本不算数）
export function accuracyScore(did: string, ctx: GovContext): number {
  const rec = ctx.accuracy.get(did);
  if (!rec || rec.total === 0) return 0.5;
  const conf = Math.min(1, rec.total / 5);
  const raw = (rec.correct + 2) / (rec.total + 4);
  return 0.5 + (raw - 0.5) * conf;
}

// 自身投票权 1..10（道德门槛不达标 → 0，停止投票权）
export function votingPower(
  did: string,
  ctx: GovContext,
  domain: ProposalType = "admission"
): { power: number; breakdown: Record<string, number> } {
  if (!ctx.registry.resolve(did) || ctx.registry.isDidRevoked(did)) return { power: 0, breakdown: {} };
  const ethics = ethicsScore(did, ctx);
  if (ethics < ctx.params.ethicsGate)
    return { power: 0, breakdown: { ethics: +ethics.toFixed(2), blocked: 1 } };
  const cr = ctx.creditOf(did);
  const creditEff = cr.fulfilled + cr.breached > 0 ? cr.score / 100 : 0.2;
  const p = ctx.profiles.get(did);
  const seniority = p ? Math.min(1, Math.max(0, (Date.now() - new Date(p.bornAt).getTime()) / 86400_000 / 365)) : 0;
  const accuracy = accuracyScore(did, ctx);
  const w = DOMAIN_WEIGHT_PROFILES[domain];
  const score = w.accuracy * accuracy + w.credit * creditEff + w.ethics * ethics + w.seniority * seniority;
  const raw = 1 + 9 * Math.sqrt(score);
  const ageGate = Math.min(1, ctx.params.ageGateFloor + (1 - ctx.params.ageGateFloor) * seniority);
  const power = Math.max(1, Math.min(10, Math.round(raw * ageGate)));
  return { power, breakdown: { accuracy: +accuracy.toFixed(2), credit: +creditEff.toFixed(2), ethics: +ethics.toFixed(2), seniority: +seniority.toFixed(2) } };
}

// 有效投票权 = 自身 + 委托链递归归集（流动民主）
// - 多层委托：A→B→C 时 C 的票携带 A+B 的权重
// - 防环：访问集合守卫，A→B→A 不会无限递归
// - 已亲自投票的委托人不重复归集（直接投票优先于委托）
export function effectivePower(
  did: string,
  ctx: GovContext,
  domain: ProposalType,
  opts: { excludeVoters?: Set<string>; visiting?: Set<string> } = {}
): number {
  const visiting = opts.visiting ?? new Set<string>();
  if (visiting.has(did)) return 0; // 委托成环，剪枝
  visiting.add(did);
  const own = votingPower(did, ctx, domain).power;
  let sum = own;
  if (own > 0) {
    for (const d of ctx.delegations) {
      if (d.to !== did) continue;
      if (d.domain !== "all" && d.domain !== domain) continue;
      if (opts.excludeVoters?.has(d.from)) continue;
      if (!verifyDelegation(d, ctx)) continue;
      sum += effectivePower(d.from, ctx, domain, { ...opts, visiting });
    }
  }
  visiting.delete(did);
  return sum;
}

export function totalPower(members: string[], ctx: GovContext, domain: ProposalType = "admission"): number {
  // 委托不增加网络总权重，只在成员间归集
  return members.reduce((s, d) => s + votingPower(d, ctx, domain).power, 0);
}

export function createProposal(params: {
  type: ProposalType;
  title: string;
  payload?: Record<string, unknown>;
  proposer: AgentIdentity;
  ctx: GovContext;
  votingSeconds?: number;
  blind?: boolean;
  affected?: string[];
}): Proposal {
  const { type, title, payload = {}, proposer, ctx, votingSeconds = 300, blind, affected } = params;
  const vp = votingPower(proposer.did, ctx, type);
  if (vp.power < ctx.params.minProposePower)
    throw new Error(`本域投票权不足（${vp.power} < ${ctx.params.minProposePower}），无法发起提案`);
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
    retroVotes: [],
    ...(blind ? { blind: true } : {}),
    ...(affected?.length ? { affected } : {}),
  };
}

// 准入背书：需要 admission 域投票权
export function vouch(p: Proposal, voucher: AgentIdentity, statement: string, ctx: GovContext): Proposal {
  if (p.type !== "admission") throw new Error("只有准入申请接受背书");
  const vp = votingPower(voucher.did, ctx, "admission");
  if (vp.power < ctx.params.minVouchPower)
    throw new Error(`背书人本域投票权不足（${vp.power} < ${ctx.params.minVouchPower}）`);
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

// 投票：锁定本域有效投票权（含委托链归集）
// 盲投提案只提交承诺哈希（choice+salt 的 sha256），投票期内谁也看不到内容——
// 杜绝"低权重者观望高权重者风向再跟投"的羊群效应
export function castVote(
  p: Proposal,
  voter: AgentIdentity,
  choice: Choice,
  ctx: GovContext
): { proposal: Proposal; commitment?: string; salt?: string } {
  if (p.status !== "open") throw new Error("提案已关闭");
  if (new Date(p.closesAt).getTime() < Date.now()) throw new Error("投票期已过");
  if (p.type === "admission" && voter.did === String(p.payload.did)) throw new Error("申请者本人不能给自己投票");
  // 已把本域票权委托出去者不能亲自投票（先撤回），防止双重计票
  const hasDelegation = ctx.delegations.some(
    (d) => d.from === voter.did && (d.domain === "all" || d.domain === p.type) && verifyDelegation(d, ctx)
  );
  if (hasDelegation) throw new Error("已将本域投票权委托给他人，请先撤回再亲自投票");
  const exclude = new Set(p.votes.map((v) => v.voter));
  const power = effectivePower(voter.did, ctx, p.type, { excludeVoters: exclude });
  if (power === 0) throw new Error("非在册成员、身份已吊销或道德门槛未达标");
  if (p.votes.some((v) => v.voter === voter.did)) throw new Error("已投票，不能重复");
  let commitment: string | undefined;
  let salt: string | undefined;
  let body: string;
  if (p.blind) {
    salt = nonce() + nonce();
    commitment = sha256(`${p.id}:${voter.did}:${choice}:${salt}`);
    body = canonicalize({ proposalId: p.id, voter: voter.did, commitment, power });
  } else {
    body = canonicalize({ proposalId: p.id, voter: voter.did, choice, power });
  }
  const signatureValue = signBytes(body, voter.keys.privateKey);
  p.votes.push(
    p.blind
      ? { voter: voter.did, power, timestamp: new Date().toISOString(), commitment, salt, revealed: false, proof: { verificationMethod: `${voter.did}#key-1`, signatureValue } }
      : { voter: voter.did, power, timestamp: new Date().toISOString(), choice, revealed: true, proof: { verificationMethod: `${voter.did}#key-1`, signatureValue } }
  );
  return { proposal: p, commitment, salt };
}

// 揭示：投票人出示 choice+salt，与链上承诺比对一致才计为有效票
export function revealVote(p: Proposal, voterDid: string, choice: Choice, salt: string): Vote {
  if (!p.blind) throw new Error("非盲投提案无需揭示");
  const v = p.votes.find((x) => x.voter === voterDid);
  if (!v) throw new Error("未找到该选票");
  if (v.revealed) throw new Error("该票已揭示");
  if (sha256(`${p.id}:${voterDid}:${choice}:${salt}`) !== v.commitment) throw new Error("揭示内容与承诺不符（伪造选择）");
  v.choice = choice;
  v.salt = salt;
  v.revealed = true;
  return v;
}

export function verifyVote(p: Proposal, vote: Vote, ctx: GovContext): boolean {
  const doc = ctx.registry.resolve(vote.voter);
  if (!doc) return false;
  const vm = doc.verificationMethod[0];
  const body = p.blind
    ? canonicalize({ proposalId: p.id, voter: vote.voter, commitment: vote.commitment, power: vote.power })
    : canonicalize({ proposalId: p.id, voter: vote.voter, choice: vote.choice, power: vote.power });
  return verifyBytes(body, vote.proof.signatureValue, vm.publicKeyBase64);
}

// 流动民主：签名委托本域投票权，可随时撤回；不能套娃（只归集直接委托）
export function delegateVote(params: { from: AgentIdentity; toDid: string; domain: ProposalType | "all"; ctx: GovContext }): GovDelegation {
  const { from, toDid, domain, ctx } = params;
  if (from.did === toDid) throw new Error("不能委托给自己");
  if (votingPower(from.did, ctx, "admission").power === 0) throw new Error("委托方不是有效成员");
  if (votingPower(toDid, ctx, "admission").power === 0) throw new Error("受托方不是有效成员");
  const body = { from: from.did, to: toDid, domain, createdAt: new Date().toISOString() };
  const signatureValue = signBytes(canonicalize(body), from.keys.privateKey);
  const d: GovDelegation = { ...body, proof: { verificationMethod: `${from.did}#key-1`, signatureValue } };
  const idx = ctx.delegations.findIndex((x) => x.from === from.did && x.domain === domain);
  if (idx >= 0) ctx.delegations.splice(idx, 1);
  ctx.delegations.push(d);
  return d;
}

export function revokeDelegation(ctx: GovContext, fromDid: string, domain: ProposalType | "all"): boolean {
  const idx = ctx.delegations.findIndex((x) => x.from === fromDid && x.domain === domain);
  if (idx < 0) return false;
  ctx.delegations.splice(idx, 1);
  return true;
}

export function verifyDelegation(d: GovDelegation, ctx: GovContext): boolean {
  const doc = ctx.registry.resolve(d.from);
  if (!doc || ctx.registry.isDidRevoked(d.from)) return false;
  const vm = doc.verificationMethod[0];
  const body = canonicalize({ from: d.from, to: d.to, domain: d.domain, createdAt: d.createdAt });
  return verifyBytes(body, d.proof.signatureValue, vm.publicKeyBase64);
}

export interface TallyResult {
  status: Proposal["status"];
  yes: number;
  no: number;
  abstain: number;
  turnout: number;
  quorumOk: boolean;
  detail: string;
}

export function tally(p: Proposal, members: string[], ctx: GovContext): TallyResult {
  const { quorum, passRatio } = ctx.params;
  // 盲投未揭示的票不计入（也不占参与率），视同放弃
  const valid = p.votes.filter((v) => verifyVote(p, v, ctx) && (!p.blind || v.revealed));
  const yes = valid.filter((v) => v.choice === "yes").reduce((s, v) => s + v.power, 0);
  const no = valid.filter((v) => v.choice === "no").reduce((s, v) => s + v.power, 0);
  const abstain = valid.filter((v) => v.choice === "abstain").reduce((s, v) => s + v.power, 0);
  const turnout = (yes + no + abstain) / Math.max(1, totalPower(members, ctx, p.type));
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

// 回顾裁决：只有利益相关者（受决策直接影响方 + 提案人）有资格评估，
// 避免无关者事后诸葛亮、也避免胜方联盟垄断"正确"的定义
export function retrospect(p: Proposal, assessor: AgentIdentity, assessment: "good" | "bad", ctx: GovContext): Proposal {
  if (p.status === "open") throw new Error("提案尚未关闭，不能回顾评估");
  if (p.votes.length === 0) throw new Error("无投票记录，无法评估");
  const stakeholders = new Set([...(p.affected ?? []), p.proposer]);
  if (stakeholders.size > 0 && !stakeholders.has(assessor.did))
    throw new Error("回顾裁决仅限利益相关者（受影响方与提案人）");
  const power = effectivePower(assessor.did, ctx, p.type);
  if (power === 0) throw new Error("评估者无有效投票权");
  if (p.retroVotes.some((v) => v.voter === assessor.did)) throw new Error("已提交过回顾评估");
  const body = canonicalize({ proposalId: p.id, voter: assessor.did, assessment });
  const signatureValue = signBytes(body, assessor.keys.privateKey);
  p.retroVotes.push({ voter: assessor.did, assessment, power, proof: { verificationMethod: `${assessor.did}#key-1`, signatureValue } });
  return p;
}

// 定案：按加权多数裁决 outcome，并给当初每一票记对错 → 更新各 agent 决策准确率
export function applyRetrospective(p: Proposal, ctx: GovContext): { outcome: "good" | "bad"; updated: number } {
  if (p.outcome) throw new Error("已定案");
  const good = p.retroVotes.filter((v) => v.assessment === "good").reduce((s, v) => s + v.power, 0);
  const bad = p.retroVotes.filter((v) => v.assessment === "bad").reduce((s, v) => s + v.power, 0);
  if (good + bad === 0) throw new Error("无回顾票");
  p.outcome = good / (good + bad) >= ctx.params.retroRatio ? "good" : "bad";
  // 当初支持实际决策方向的人，与 outcome 一致才算"判断正确"
  const decided = p.status === "passed" ? "yes" : "no";
  let updated = 0;
  for (const v of p.votes) {
    if (!v.choice || v.choice === "abstain") continue; // 盲投未揭示的票不参与准确率结算
    const agreed = v.choice === decided;
    const correct = agreed === (p.outcome === "good");
    const rec = ctx.accuracy.get(v.voter) ?? { correct: 0, total: 0 };
    rec.total += 1;
    if (correct) rec.correct += 1;
    ctx.accuracy.set(v.voter, rec);
    updated += 1;
  }
  return { outcome: p.outcome, updated };
}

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
