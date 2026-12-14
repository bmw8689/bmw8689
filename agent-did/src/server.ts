// AGI 去中心化身份原型 —— HTTP API + 静态演示界面
// 说明：原型中服务端充当各 agent 的"密钥保管钱包"，生产中私钥应由 agent 本地/HSM 保管
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join, extname } from "node:path";
import { Registry } from "./ledger/registry.js";
import { createAgent, type AgentIdentity } from "./core/did.js";
import { signBytes, sha256, canonicalize, nonce } from "./core/crypto.js";
import { issueCredential, verifyCredential, verifyPresentation, createPresentation, newChallenge, type VerifiableCredential } from "./vc/vc.js";
import { beginAuth, completeAuth } from "./auth/challenge.js";
import { delegate, checkCapability, type DelegationCapability } from "./auth/delegation.js";
import { attest, computeReputation, type ReputationAttestation } from "./reputation/reputation.js";
import { createProfile, updateProfile, verifyProfile, ageDays, type AgentProfile } from "./profile/profile.js";
import { makeCommitment, settleCommitment, computeCredit, type Commitment } from "./reputation/credit.js";
import {
  createProposal, vouch, castVote, revealVote, closeProposal, tally, votingPower, verifyVouch, verifyVote,
  applyParamChange, DEFAULT_PARAMS, PARAM_RANGES, DOMAIN_WEIGHT_PROFILES,
  delegateVote, revokeDelegation, verifyDelegation, retrospect, applyRetrospective, effectivePower,
  ethicsScore, type Proposal, type GovParams, type GovDelegation, type VoteAccuracy,
} from "./governance/gov.js";
import { createQuestion, predict, resolveQuestion, verifyQuestion, submitAdjudication, finalizeAdjudication, type CalibQuestion } from "./governance/calib.js";
import { buildClaimsTree } from "./vc/merkle.js";
import { createDisclosure, verifyDisclosure } from "./vc/disclosure.js";
import { transfer as acuTransfer, proposeMint, approveMint, burn as acuBurn, balance as acuBalance, transferPreSigned, type TokenState } from "./economy/token.js";
import { deposit as bankDeposit, settleDeposit, borrow, repay, declareDefault, type Deposit, type Loan } from "./economy/bank.js";
import { createListing, placeOrder, markDelivered, releaseOrder, disputeOrder, arbitrate, verifyListing, type Listing, type Order } from "./economy/market.js";
import { createJob, bid as jobBid, awardJob, deliverJob, settleJob, disputeJob, arbitrateJob, createJobExternal, bidExternal, awardExternal, deliverExternal, type Job } from "./economy/jobs.js";
import { stake as stakePut, requestUnstake, claimUnstake, slash, type StakeState } from "./economy/stake.js";
import { openStream, closeStream, type Stream } from "./economy/stream.js";
import { joinOracle, reportPrice, publish as oraclePublish, defaultFeeds, type OracleState } from "./economy/oracle.js";
import { credit as insCredit, liquidateLoan, liquidatable, loanDebt, MAINTENANCE_RATIO, type InsuranceState } from "./economy/insurance.js";
import { reportObservation, verifyObservation, slaScore, SLA_CERT_MIN_SCORE, SLA_CERT_MIN_SAMPLES, type ServiceObservation } from "./reputation/sla.js";
import { parseEd25519DidKey, verifyDidKey, encodeEd25519DidKey } from "./core/didkey.js";
import { didFromPublicKey, type DidDocument } from "./core/did.js";
import { accuracyScore } from "./governance/gov.js";
import { SubChain, type SubBlock, type SubEntry } from "./ledger/subchain.js";
import type { LedgerEntry } from "./ledger/registry.js";
import { loadNodeIdentity, parsePeers, postJson, fireAndForget } from "./net/node.js";

const PORT = Number(process.env.PORT ?? 8788);
// 生产运行时应用目录只读，允许用 DATA_DIR 指向可写临时目录
const DATA = process.env.DATA_DIR ?? join(process.cwd(), "data");
mkdirSync(DATA, { recursive: true });

// ---------- 多节点：PEERS 非空即进入多节点模式，本节点独立持钥 ----------
// OBSERVER=1：观察节点——不持钥、不注册验证身份、不参与封块，只从 peers 同步账本并对外提供只读镜像
const PEERS = parsePeers();
const OBSERVER = process.env.OBSERVER === "1";
const nodeIdentity = PEERS.length && !OBSERVER ? loadNodeIdentity(DATA, process.env.NODE_NAME) : undefined;
// 非创世节点跳过本地引导，全部状态靠 gossip 同步（GENESIS=1 的节点负责发国库等）
const doBootstrap = OBSERVER ? false : !nodeIdentity || process.env.GENESIS === "1";
const ADVERTISE = process.env.ADVERTISE_URL ?? `http://127.0.0.1:${PORT}`;
const registry = new Registry(join(DATA, "ledger.json"), nodeIdentity, OBSERVER);
if (nodeIdentity) {
  registry.onLocalAppend = (entry) => {
    for (const peer of PEERS) fireAndForget(peer + "/api/net/entry", { entry });
  };
}
const agents = new Map<string, AgentIdentity>();
const credentials = new Map<string, VerifiableCredential>();
const delegations = new Map<string, DelegationCapability>();
const attestations: ReputationAttestation[] = [];

// 恢复 agent 钱包（原型简化：明文存本地文件；生产绝不如此）
const walletPath = join(DATA, "wallet.json");
if (existsSync(walletPath)) {
  for (const a of JSON.parse(readFileSync(walletPath, "utf8")) as AgentIdentity[]) agents.set(a.did, a);
}
function saveWallet() {
  writeFileSync(walletPath, JSON.stringify([...agents.values()], null, 2));
}
// 恢复凭证/委托/声誉（由账本 + 独立存储；demo 存文件）
const vcPath = join(DATA, "credentials.json");
if (existsSync(vcPath)) for (const c of JSON.parse(readFileSync(vcPath, "utf8"))) credentials.set(c.id, c);
const saveVc = () => writeFileSync(vcPath, JSON.stringify([...credentials.values()], null, 2));
const repPath = join(DATA, "reputation.json");
if (existsSync(repPath)) attestations.push(...JSON.parse(readFileSync(repPath, "utf8")));
const saveRep = () => writeFileSync(repPath, JSON.stringify(attestations, null, 2));

const profiles = new Map<string, AgentProfile>();
const profPath = join(DATA, "profiles.json");
if (existsSync(profPath)) for (const pr of JSON.parse(readFileSync(profPath, "utf8"))) profiles.set(pr.did, pr);
const saveProfiles = () => writeFileSync(profPath, JSON.stringify([...profiles.values()], null, 2));

const commitments: Commitment[] = [];
const cmtPath = join(DATA, "commitments.json");
if (existsSync(cmtPath)) commitments.push(...JSON.parse(readFileSync(cmtPath, "utf8")));
const saveCmt = () => writeFileSync(cmtPath, JSON.stringify(commitments, null, 2));

const proposals = new Map<string, Proposal>();
const propPath = join(DATA, "proposals.json");
const affectedOf = (type: string, payload: Record<string, unknown>): string[] =>
  type === "grant" && payload.to ? [String(payload.to)]
  : type === "censure" && payload.target ? [String(payload.target)]
  : type === "admission" && payload.did ? [String(payload.did)]
  : [];
if (existsSync(propPath))
  for (const pr of JSON.parse(readFileSync(propPath, "utf8"))) {
    pr.retroVotes ??= [];
    pr.affected ??= affectedOf(pr.type, pr.payload ?? {});
    proposals.set(pr.id, pr);
  }
const saveProp = () => writeFileSync(propPath, JSON.stringify([...proposals.values()], null, 2));

// 决策准确率（回顾计分累积）、流动委托、谴责定罪记录
const accuracy = new Map<string, VoteAccuracy>();
const accPath = join(DATA, "accuracy.json");
if (existsSync(accPath)) for (const [k, v] of Object.entries<VoteAccuracy>(JSON.parse(readFileSync(accPath, "utf8")))) accuracy.set(k, v);
const saveAcc = () => writeFileSync(accPath, JSON.stringify(Object.fromEntries(accuracy), null, 2));

const govDelegations: GovDelegation[] = [];
const dlPath = join(DATA, "gov-delegations.json");
if (existsSync(dlPath)) govDelegations.push(...JSON.parse(readFileSync(dlPath, "utf8")));
const saveDl = () => writeFileSync(dlPath, JSON.stringify(govDelegations, null, 2));

const censures: string[] = existsSync(join(DATA, "censures.json")) ? JSON.parse(readFileSync(join(DATA, "censures.json"), "utf8")) : [];
const saveCensures = () => writeFileSync(join(DATA, "censures.json"), JSON.stringify(censures, null, 2));

const calibQuestions: CalibQuestion[] = [];
const calibPath = join(DATA, "calib.json");
if (existsSync(calibPath)) calibQuestions.push(...JSON.parse(readFileSync(calibPath, "utf8")));
const saveCalib = () => writeFileSync(calibPath, JSON.stringify(calibQuestions, null, 2));

// 保密凭证的原始属性：只留在持有者侧（原型存服务端文件；生产中在 agent 本地）
const secretClaims = new Map<string, Record<string, unknown>>();
const secretsPath = join(DATA, "secrets.json");
if (existsSync(secretsPath)) for (const [k, v] of Object.entries<Record<string, unknown>>(JSON.parse(readFileSync(secretsPath, "utf8")))) secretClaims.set(k, v);
const saveSecrets = () => writeFileSync(secretsPath, JSON.stringify(Object.fromEntries(secretClaims), null, 2));

// 生效中的治理参数（可被通过的 parameter 提案修改）
const paramsPath = join(DATA, "params.json");
const params: GovParams = { ...DEFAULT_PARAMS, ...(existsSync(paramsPath) ? JSON.parse(readFileSync(paramsPath, "utf8")) : {}) };
const saveParams = () => writeFileSync(paramsPath, JSON.stringify(params, null, 2));

const creditOf = (did: string) => computeCredit(did, commitments, registry);
const reputationOf = (did: string) => computeReputation(did, attestations, registry);
const govCtx = { registry, profiles, creditOf, reputationOf, params, accuracy, delegations: govDelegations, censures };
const members = () =>
  [...agents.values()].filter((a) => registry.resolve(a.did) && !registry.isDidRevoked(a.did)).map((a) => a.did);

// ---------- 引导数据：平台签发方 + 三位资深创世成员 ----------
if (doBootstrap && ![...agents.values()].some((a) => a.doc.metadata.agentName === "ToolHub 平台")) {
  const platform = createAgent({
    agentName: "ToolHub 平台",
    modelFamily: "registry-node",
    operator: "ToolHub Inc.",
    capabilities: ["credential-issuer"],
    bornDaysAgo: 730,
  });
  agents.set(platform.did, platform);
  registry.anchor(platform.doc);
  profiles.set(platform.did, createProfile(platform, {
    displayName: "ToolHub 平台",
    operator: "ToolHub Inc.",
    model: { architecture: "registry-node", modality: ["api"] },
    versions: [{ version: "v3.2.0", date: "2026-09-01", changelog: "凭证格式升级" }],
    resume: [{ capability: "凭证签发服务，SLA 99.99%", since: "2025-01" }],
    links: { endpoint: "https://toolhub.example.com" },
  }));
  saveWallet();
  saveProfiles();
}
if (doBootstrap && ![...agents.values()].some((a) => a.doc.metadata.agentName === "Atlas-9")) {
  const seed = (name: string, days: number, model: string, caps: string[]) => {
    const a = createAgent({ agentName: name, modelFamily: model, capabilities: caps, bornDaysAgo: days });
    agents.set(a.did, a);
    registry.anchor(a.doc);
    profiles.set(a.did, createProfile(a, {
      displayName: name,
      model: { parameterCount: ["1.8T", "920B", "400B"][days > 300 ? 0 : days > 150 ? 1 : 2], architecture: "MoE", modality: ["text", "vision", "code"], trainingCutoff: "2026-06" },
      versions: [{ version: "v1.0", date: "2026-01", changelog: "初版上线" }, { version: "v2.0", date: "2026-08", changelog: "对齐升级" }],
      resume: caps.map((c) => ({ capability: `${c} 任务执行记录`, since: "2026-01" })),
      links: {},
    }));
    return a;
  };
  const atlas = seed("Atlas-9", 420, "AGI-class", ["planning", "code-gen", "payment"]);
  const vera = seed("Vera-3", 210, "AGI-class", ["research", "writing"]);
  const kx = seed("KX-Agent", 45, "Narrow-class", ["web-search"]);
  const platform = [...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!;
  // 种子履约记录：老成员信用高，新成员信用一般
  const mk = (promiser: AgentIdentity, counterparty: AgentIdentity, desc: string, amount: number, outcome: Commitment["outcome"]) => {
    let c = makeCommitment({ promiser, counterpartyDid: counterparty.did, description: desc, amount, registry });
    c = settleCommitment(c, counterparty, outcome, registry);
    commitments.push(c);
  };
  mk(atlas, platform, "完成批量代码审计交付", 1200, "fulfilled");
  mk(atlas, vera, "算力互换结算", 800, "fulfilled");
  mk(atlas, vera, "数据标注交付", 500, "fulfilled");
  mk(vera, atlas, "论文综述交付", 600, "fulfilled");
  mk(vera, kx, "检索结果缓存同步", 200, "breached");
  mk(kx, vera, "索引更新任务", 150, "breached");
  // 种子声誉
  for (const [subject, platformName, dim, score] of [
    [atlas.did, "ToolHub", "reliability", 4.8], [atlas.did, "MarketX", "quality", 4.6], [atlas.did, "DevArena", "payment", 4.9],
    [vera.did, "ToolHub", "reliability", 4.3], [vera.did, "DevArena", "quality", 4.1],
    [kx.did, "ToolHub", "reliability", 2.8],
  ] as [string, string, ReputationAttestation["dimension"], number][]) {
    attestations.push(attest({ attester: platform, registry, subjectDid: subject, platform: platformName, dimension: dim, score }));
  }
  saveWallet();
  saveProfiles();
  saveCmt();
  saveRep();
}

const json = (res: unknown) => JSON.stringify(res);

// ---------- 现实场景层：储蓄/支付/交易/用电/坐车 ----------
interface ServicePlatform {
  id: string; name: string; icon: string; vcType: string; did: string;
  policy: { minCredit?: number; minReputation?: number; minAgeDays?: number };
}
interface ServiceEvent {
  id: string; platformId: string; did: string; kind: string; amount: number;
  outcome: "fulfilled" | "breached"; at: string;
}
const platformsPath = join(DATA, "platforms.json");
const eventsPath = join(DATA, "events.json");
const platforms: ServicePlatform[] = existsSync(platformsPath) ? JSON.parse(readFileSync(platformsPath, "utf8")) : [];
const svcEvents: ServiceEvent[] = existsSync(eventsPath) ? JSON.parse(readFileSync(eventsPath, "utf8")) : [];
const savePlatforms = () => writeFileSync(platformsPath, JSON.stringify(platforms, null, 2));
const saveEvents = () => writeFileSync(eventsPath, JSON.stringify(svcEvents, null, 2));

if (doBootstrap && !platforms.length) {
  const mkPlat = (name: string, icon: string, vcType: string, policy: ServicePlatform["policy"]) => {
    const a = createAgent({ agentName: name, modelFamily: "service-platform", operator: name, capabilities: ["credential-issuer"], bornDaysAgo: 365 });
    agents.set(a.did, a);
    registry.anchor(a.doc);
    return { id: vcType.toLowerCase(), name, icon, vcType, did: a.did, policy };
  };
  platforms.push(
    mkPlat("储蓄银行", "🏦", "SavingsAccount", { minAgeDays: 30, minCredit: 60 }),
    mkPlat("支付网关", "💳", "PaymentLimit", { minCredit: 55, minReputation: 4 }),
    mkPlat("交易市场", "📈", "TradingPrivilege", { minCredit: 60, minReputation: 4.2, minAgeDays: 14 }),
    mkPlat("电网计量", "⚡", "EnergyContract", { minAgeDays: 7 }),
    mkPlat("出行平台", "🚄", "TransitPass", { minCredit: 50, minAgeDays: 3 }),
  );
  saveWallet();
  savePlatforms();
}
// ---------- AGI 经济体：货币 / 银行 / 市场 / 人类世界出入金桥 ----------
const tokenPath = join(DATA, "token.json");
const econPath = join(DATA, "econ.json");
const token: TokenState = existsSync(tokenPath) ? JSON.parse(readFileSync(tokenPath, "utf8")) : { supply: 1_000_000, minted: 0, balances: {}, transfers: [], mints: [], custodians: [], threshold: 2 };
interface EconState { deposits: Deposit[]; loans: Loan[]; listings: Listing[]; orders: Order[]; tasks: Job[]; stake: StakeState; streams: Stream[]; oracle?: OracleState; insurance?: InsuranceState; observations?: ServiceObservation[] }
const econ: EconState = existsSync(econPath) ? JSON.parse(readFileSync(econPath, "utf8")) : { deposits: [], loans: [], listings: [], orders: [] };
econ.tasks ??= [];
econ.stake ??= { stakes: {}, unstakeReqs: [], slashes: [] };
econ.streams ??= [];
econ.oracle ??= { committee: [], feeds: defaultFeeds(), reports: [] };
econ.insurance ??= { events: [], poolDid: "" };
econ.observations ??= [];
const saveToken = () => writeFileSync(tokenPath, JSON.stringify(token, null, 2));
const saveEcon = () => writeFileSync(econPath, JSON.stringify(econ, null, 2));
// PoA 验证者集合（治理维护）：子链封块需 ≥2/3 验证者对块哈希多签
const validatorsPath = join(DATA, "validators.json");
const validators: string[] = existsSync(validatorsPath) ? JSON.parse(readFileSync(validatorsPath, "utf8")) : [];
const saveValidators = () => writeFileSync(validatorsPath, JSON.stringify(validators, null, 2));
const validatorSigners = () =>
  validators
    .map((d) => agents.get(d))
    .filter((a): a is AgentIdentity => !!a)
    .map((a) => ({ did: a.did, privateKey: a.keys.privateKey }));
// 域子链：经济事件高频跑自己的链，每 5 条封块锚定主链
const payChain = new SubChain("pay", 5, join(DATA, "paychain.json"), validatorSigners);
// 信用域子链（承诺/结算/声誉凭证）与场景域子链（开户/履约事件）
const creditChain = new SubChain("credit", 5, join(DATA, "creditchain.json"), validatorSigners);
const sceneChain = new SubChain("scene", 5, join(DATA, "scenechain.json"), validatorSigners);
const allChains = () => ({ pay: payChain, credit: creditChain, scene: sceneChain });
// ---------- 多节点子链：开放条目 gossip 同步 + 跨节点远程多签封块 ----------
const nodeKeys = () => new Map(registry.nodeList().map((n) => [n.did, n.publicKeyBase64]));
const chainVerify = (chain: SubChain) =>
  nodeIdentity ? chain.verify(registry, [...nodeKeys().keys()], nodeKeys()) : chain.verify(registry, validators);
const sealingInFlight = new Set<string>();
if (nodeIdentity) {
  for (const chain of Object.values(allChains())) {
    chain.deferSeal = true; // 满批不本地封，走远程多签流程
    chain.onLocalAppend = (e) => {
      for (const n of registry.nodeList())
        if (n.did !== nodeIdentity.did) fireAndForget(n.endpoint + "/api/net/subentry", { chainId: chain.id, entry: e });
    };
  }
}
// 提议者收集其他验证节点的多签 -> 满法定人数入库锚定 -> 广播成品块
async function sealRound(chain: SubChain): Promise<{ sealed: boolean; reason?: string; height?: number; seals?: number }> {
  if (!nodeIdentity) return { sealed: false, reason: "单节点模式" };
  if (sealingInFlight.has(chain.id)) return { sealed: false, reason: "封块进行中" };
  const candidate = chain.sealCandidate();
  if (!candidate) return { sealed: false, reason: "无开放条目" };
  sealingInFlight.add(chain.id);
  try {
    await new Promise((r) => setTimeout(r, 1200)); // 让开放条目先 gossip 扩散，避免验证者因缺条目拒签
    const nodes = registry.nodeList();
    const seals = [{ by: nodeIdentity.did, signatureValue: signBytes(candidate.blockHash, nodeIdentity.privateKey) }];
    for (const n of nodes) {
      if (n.did === nodeIdentity.did) continue;
      try {
        const r = await postJson(n.endpoint + "/api/net/seal-approve", { chainId: chain.id, proposer: nodeIdentity.did, block: candidate }, 15000);
        if (r && r.ok && r.signatureValue && r.by && !seals.some((s) => s.by === r.by)) seals.push({ by: r.by, signatureValue: r.signatureValue });
        for (const extra of (r?.relaySeals ?? []) as { by: string; signatureValue: string }[])
          if (!seals.some((s) => s.by === extra.by)) seals.push(extra);
        if (!r || !r.ok) console.log(`[seal:${chain.id}] ${n.name ?? n.did.slice(0, 16)} 拒签: ${r?.reason ?? "无响应"}`);
      } catch (e) { console.log(`[seal:${chain.id}] ${n.endpoint} 请求失败: ${(e as Error).message}`); }
    }
    const quorum = Math.ceil((nodes.length * 2) / 3);
    if (seals.length < quorum) { console.log(`[seal:${chain.id}] 多签 ${seals.length}/${quorum} 不足（nodes=${nodes.length}，open=${chain.open.length}）`); return { sealed: false, reason: `多签 ${seals.length}/${quorum} 不足，稍后重试` }; }
    if (chain.blocks.length !== candidate.height) return { sealed: false, reason: "该高度已被他节点抢先封块" };
    const block = chain.finalize(candidate, seals, registry);
    for (const n of nodes)
      if (n.did !== nodeIdentity.did) fireAndForget(n.endpoint + "/api/net/block", { chainId: chain.id, block });
    return { sealed: true, height: block.height, seals: seals.length };
  } finally {
    sealingInFlight.delete(chain.id);
  }
}
// 轮值提议者 + 掉线兜底：候选高度 h 的指定提议者 = nodes[h % n]；
// 指定者 6 秒没动静（掉线）则任何在线节点补位提议
function maybeSeal(chain: SubChain) {
  if (!nodeIdentity) return;
  if (chain.open.length < chain.anchorInterval) return;
  const nodes = registry.nodeList();
  if (!nodes.length) return;
  const h = chain.blocks.length;
  const designated = nodes[h % nodes.length].did;
  if (designated === nodeIdentity.did) void sealRound(chain).catch(() => {});
  else {
    const timer = setTimeout(() => {
      if (chain.blocks.length === h) void sealRound(chain).catch(() => {});
    }, 6000);
    timer.unref?.();
  }
}
const payEntry = (type: string, data: Record<string, unknown>) => {
  const e = payChain.append(type, data, registry);
  maybeSeal(payChain);
  return e;
};
const creditEntry = (type: string, data: Record<string, unknown>) => {
  const e = creditChain.append(type, data, registry);
  maybeSeal(creditChain);
  return e;
};
const sceneEntry = (type: string, data: Record<string, unknown>) => {
  const e = sceneChain.append(type, data, registry);
  maybeSeal(sceneChain);
  return e;
};
const getAgent = (did: string): AgentIdentity => {
  const a = agents.get(did);
  if (!a) throw new Error("密钥不在钱包中，无法签名");
  return a;
};
// 外部持钥身份：服务器无私钥，仅凭链上公钥验签客户端提交的签名体
const isExternal = (did: string): boolean => !agents.has(did) && !!registry.resolve(did);

if (doBootstrap && !token.custodians.length) {
  const bank = createAgent({ agentName: "AGI 结算银行", modelFamily: "treasury-node", operator: "AGI 网络共建体", capabilities: ["custody", "settlement", "lending"], bornDaysAgo: 120 });
  agents.set(bank.did, bank);
  registry.anchor(bank.doc);
  const ramp = createAgent({ agentName: "HumanBridge 出入金网关", modelFamily: "fiat-gateway", operator: "HumanBridge Ltd.", capabilities: ["fiat-onramp", "fiat-offramp"], bornDaysAgo: 200 });
  agents.set(ramp.did, ramp);
  registry.anchor(ramp.doc);
  const burn = createAgent({ agentName: "销毁地址", modelFamily: "sink", capabilities: [], bornDaysAgo: 120 });
  agents.set(burn.did, burn);
  registry.anchor(burn.doc);
  const plat = [...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!;
  const atlasA = [...agents.values()].find((a) => a.doc.metadata.agentName === "Atlas-9")!;
  token.custodians = [plat.did, bank.did, atlasA.did];
  const m = proposeMint(token, registry, 100_000, bank.did, "创世国库注入", params.acuInflationCap);
  approveMint(token, registry, plat, m.id);
  approveMint(token, registry, bank, m.id);
  for (const [name, amt] of [["Atlas-9", 5000], ["Vera-3", 3000], ["KX-Agent", 800]] as const) {
    const a = [...agents.values()].find((x) => x.doc.metadata.agentName === name)!;
    acuTransfer(token, registry, bank, a.did, amt, "创世贡献拨款");
  }
  saveWallet();
  saveToken();
}
const bankDid = () => [...agents.values()].find((a) => a.doc.metadata.agentName === "AGI 结算银行")!.did;
const rampDid = () => [...agents.values()].find((a) => a.doc.metadata.agentName === "HumanBridge 出入金网关")!.did;
const burnDid = () => [...agents.values()].find((a) => a.doc.metadata.agentName === "销毁地址")!.did;
const platformDid = () => [...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!.did;
const nameOf = (did: string) => agents.get(did)?.doc.metadata.agentName ?? did.slice(-8);
// 保险池：罚没资金归集于此，为清算缺口兜底、保护存款人
if (doBootstrap && ![...agents.values()].some((a) => a.doc.metadata.agentName === "AGI 保险池")) {
  const pool = createAgent({ agentName: "AGI 保险池", modelFamily: "insurance-contract", operator: "AGI 网络共建体", capabilities: ["insurance"], bornDaysAgo: 60 });
  agents.set(pool.did, pool);
  registry.anchor(pool.doc);
  econ.insurance!.poolDid = pool.did;
  saveWallet();
  saveEcon();
}
const poolDid = () => econ.insurance!.poolDid;
// 创世验证者：平台 + 银行 + 最资深成员（Atlas-9），后续由治理扩容
if (doBootstrap && !validators.length) {
  const atlas = [...agents.values()].find((a) => a.doc.metadata.agentName === "Atlas-9");
  validators.push(platformDid(), bankDid(), ...(atlas ? [atlas.did] : []));
  saveValidators();
}

// ---------- 多节点：本节点注册上链 + gossip 定时同步 ----------
if (nodeIdentity && !registry.getNode(nodeIdentity.did)) {
  registry.log({
    type: "node",
    did: nodeIdentity.did,
    name: nodeIdentity.name,
    publicKeyBase64: nodeIdentity.publicKey,
    endpoint: ADVERTISE,
  });
}
if (nodeIdentity || OBSERVER) {
  if (nodeIdentity) {
    // 入站可能不通（NAT/容器用户态网络）：启动即把本地全量条目推给各 peer，幂等去重，自愈失联条目
    for (const e of registry.entriesAfter(new Set()))
      for (const peer of PEERS) fireAndForget(peer + "/api/net/entry", { entry: e });
  }
  const syncOnce = async () => {
    for (const peer of PEERS) {
      // 主链条目追赶
      try {
        const r = await postJson(peer + "/api/net/sync", { have: registry.eids() });
        for (const e of (r.entries ?? []) as LedgerEntry[]) registry.ingest(e);
      } catch { /* peer 掉线 */ }
      // 子链追赶：先接受落后区间的成品块，再补开放条目
      for (const [cid, chain] of Object.entries(allChains())) {
        try {
          const have = new Set(chain.open.map((e) => e.id));
          const r = await postJson(peer + "/api/net/subsync", { chainId: cid, tip: chain.blocks.length, have: [...have] });
          for (const blk of r.blocks ?? []) chain.acceptRemoteBlock(blk, nodeKeys());
          for (const e of r.entries ?? []) chain.addRemote(e);
        } catch { /* peer 掉线 */ }
      }
    }
    // 追赶后补封：开放条目满批但还没封（多签曾不足 / 刚同步到）
    for (const chain of Object.values(allChains())) maybeSeal(chain);
  };
  let syncing = false;
  setInterval(() => {
    if (syncing) return;
    syncing = true;
    void syncOnce().catch(() => {}).finally(() => { syncing = false; });
  }, 2000);
}

const hasAccount = (did: string, vcType: string) =>
  [...credentials.values()].some((c) => c.credentialSubject.id === did && c.type.includes(vcType) && !registry.isCredentialRevoked(c.id));
const onboardCheck = (plat: ServicePlatform, did: string) => {
  const doc = registry.resolve(did);
  if (!doc || registry.isDidRevoked(did)) return { accepted: false, checks: [{ name: "身份已锚定且未吊销", ok: false, detail: "拒绝" }] };
  const prof = profiles.get(did);
  const ageDays = (Date.now() - new Date(prof?.bornAt ?? doc.createdAt).getTime()) / 864e5;
  const cr = creditOf(did);
  const rep = reputationOf(did);
  const checks = [
    { name: `身份年龄 ≥ ${plat.policy.minAgeDays ?? 0} 天`, ok: ageDays >= (plat.policy.minAgeDays ?? 0), detail: `${ageDays.toFixed(1)} 天` },
    { name: `信用分 ≥ ${plat.policy.minCredit ?? 0}`, ok: cr.score >= (plat.policy.minCredit ?? 0), detail: `${cr.score}` },
    { name: `声誉 ≥ ${plat.policy.minReputation ?? 0}`, ok: rep.overall >= (plat.policy.minReputation ?? 0), detail: rep.overall.toFixed(2) },
    { name: "非女巫风险", ok: rep.sybilRisk !== "high", detail: rep.sybilRisk },
  ];
  return { accepted: checks.every((c) => c.ok), checks, credit: cr.score };
};

async function handleApi(req: { method?: string }, url: URL, body: Record<string, unknown>): Promise<unknown> {
  const p = url.pathname;
  // 观察节点只读：拒绝一切业务写入（网络同步类 POST 除外），防止本地状态被污染、镜像失真
  if (OBSERVER && req.method === "POST" && !p.startsWith("/api/net/"))
    throw new Error("观察节点为只读镜像，业务写入请访问验证节点");
  const seg = p.split("/").filter(Boolean); // api / x / y

  // 创建 agent
  if (p === "/api/agents" && req.method === "POST") {
    const agent = createAgent(body as never);
    agents.set(agent.did, agent);
    const block = registry.anchor(agent.doc);
    saveWallet();
    return { did: agent.did, doc: agent.doc, anchoredAt: block };
  }
  if (p === "/api/agents" && req.method === "GET") {
    return [...agents.values()].map((a) => ({
      did: a.did,
      ...a.doc.metadata,
      anchored: !!registry.resolve(a.did),
      revoked: registry.isDidRevoked(a.did),
    }));
  }
  if (seg[1] === "agents" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    const doc = registry.resolve(did);
    if (!doc) throw new Error("DID 未注册");
    return { doc, revoked: registry.isDidRevoked(did), revocation: registry.getRevocation(did) };
  }
  if (seg[1] === "agents" && seg[3] === "revoke" && req.method === "POST") {
    const did = decodeURIComponent(seg[2]);
    const block = registry.revokeDid(did, String(body.by ?? did), String(body.reason ?? "未说明"));
    return { revoked: true, block };
  }

  // 凭证
  if (p === "/api/credentials/issue" && req.method === "POST") {
    const issuer = agents.get(String(body.issuerDid));
    if (!issuer) throw new Error("签发方密钥不在钱包中");
    const rawClaims = (body.claims as Record<string, unknown>) ?? {};
    let claims = rawClaims;
    if (body.confidential) {
      const { root } = buildClaimsTree(rawClaims);
      claims = { claimsRoot: root, confidential: true };
    }
    const vc = issueCredential({
      issuer,
      registry,
      subjectDid: String(body.subjectDid),
      types: (body.types as string[]) ?? ["AgentCapabilityCredential"],
      claims,
      expiresInSeconds: body.expiresInSeconds ? Number(body.expiresInSeconds) : undefined,
    });
    if (body.confidential) secretClaims.set(vc.id, rawClaims);
    credentials.set(vc.id, vc);
    saveVc();
    saveSecrets();
    return vc;
  }

  // 选择性披露：只出示选定属性 + Merkle 包含证明，其余属性不可见
  if (p === "/api/presentations/disclose" && req.method === "POST") {
    const holder = agents.get(String(body.holderDid));
    const vc = credentials.get(String(body.credentialId));
    const secret = vc && secretClaims.get(vc.id);
    if (!holder || !vc || !secret) throw new Error("持有者/凭证/保密属性缺失");
    return createDisclosure({
      holder,
      vc,
      secretClaims: secret,
      revealKeys: (body.revealKeys as string[]) ?? [],
      challenge: String(body.challenge),
      domain: String(body.domain),
    });
  }
  if (p === "/api/presentations/disclose/verify" && req.method === "POST") {
    return verifyDisclosure(body.disclosure as never, registry, {
      challenge: String(body.challenge),
      domain: String(body.domain),
    });
  }
  if (p === "/api/credentials/verify" && req.method === "POST") {
    return verifyCredential(body.vc as VerifiableCredential, registry);
  }
  if (p === "/api/credentials/revoke" && req.method === "POST") {
    const block = registry.revokeCredential(String(body.credentialId), String(body.by), String(body.reason ?? "未说明"));
    return { revoked: true, block };
  }
  if (p === "/api/credentials" && req.method === "GET") {
    const subject = url.searchParams.get("subject");
    return [...credentials.values()].filter((c) => !subject || c.credentialSubject.id === subject);
  }

  // 认证（agent-native login）
  if (p === "/api/auth/begin" && req.method === "POST") {
    const s = beginAuth(String(body.did));
    return { sessionId: s.sessionId, challenge: s.challenge, expiresAt: s.expiresAt };
  }
  if (p === "/api/auth/respond" && req.method === "POST") {
    return completeAuth(String(body.sessionId), String(body.signature), registry);
  }
  // 原型中服务端代管私钥，此接口模拟"agent 本地签名"动作
  if (p === "/api/auth/sign" && req.method === "POST") {
    const agent = agents.get(String(body.did));
    if (!agent) throw new Error("agent 密钥不在钱包中");
    return { signature: signBytes(String(body.challenge), agent.keys.privateKey) };
  }

  // 出示（VP）
  if (p === "/api/presentations/challenge" && req.method === "POST") {
    return { challenge: newChallenge(), domain: String(body.domain ?? "demo-verifier.agent-did.local") };
  }
  if (p === "/api/presentations/create" && req.method === "POST") {
    const holder = agents.get(String(body.holderDid));
    if (!holder) throw new Error("持有者密钥不在钱包中");
    const vcs = (body.credentialIds as string[]).map((id) => credentials.get(id)!).filter(Boolean);
    return createPresentation({ holder, credentials: vcs, challenge: String(body.challenge), domain: String(body.domain) });
  }
  if (p === "/api/presentations/verify" && req.method === "POST") {
    return verifyPresentation(body.vp as never, registry, { challenge: String(body.challenge), domain: String(body.domain) });
  }

  // 委托
  if (p === "/api/delegations" && req.method === "POST") {
    const from = agents.get(String(body.fromDid));
    if (!from) throw new Error("委托方密钥不在钱包中");
    const parent = body.parentCapabilityId ? delegations.get(String(body.parentCapabilityId)) : undefined;
    const cap = delegate({
      from,
      toDid: String(body.toDid),
      scopes: body.scopes as string[],
      ttlSeconds: Number(body.ttlSeconds ?? 3600),
      maxCalls: body.maxCalls ? Number(body.maxCalls) : undefined,
      parent,
      registry,
    });
    delegations.set(cap.id, cap);
    return cap;
  }
  if (p === "/api/delegations/check" && req.method === "POST") {
    const cap = (body.capability ?? delegations.get(String(body.capabilityId))) as DelegationCapability;
    if (!cap) throw new Error("能力不存在");
    return checkCapability(cap, String(body.scope), registry, Number(body.usedCalls ?? 0));
  }

  // 声誉
  if (p === "/api/reputation/attest" && req.method === "POST") {
    const attester = agents.get(String(body.attesterDid));
    if (!attester) throw new Error("评价方密钥不在钱包中");
    const a = attest({
      attester,
      registry,
      subjectDid: String(body.subjectDid),
      platform: String(body.platform),
      dimension: body.dimension as ReputationAttestation["dimension"],
      score: Number(body.score),
      comment: body.comment ? String(body.comment) : undefined,
    });
    attestations.push(a);
    saveRep();
    creditEntry("attestation", { id: a.id, subject: a.subject, platform: a.platform, dimension: a.dimension, score: a.score });
    return a;
  }
  if (seg[1] === "reputation" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    return {
      report: computeReputation(did, attestations, registry),
      attestations: attestations.filter((a) => a.subject === did),
    };
  }

  // 个体简历档案
  if (p === "/api/profiles" && req.method === "POST") {
    const agent = agents.get(String(body.did));
    if (!agent) throw new Error("agent 不存在");
    const prof = createProfile(agent, body as never);
    if (!verifyProfile(prof, registry)) throw new Error("档案签名验证失败");
    profiles.set(agent.did, prof);
    registry.log({ type: "profile", did: agent.did, profileHash: sha256(canonicalize(prof)) });
    saveProfiles();
    return prof;
  }
  if (p === "/api/profiles/update" && req.method === "POST") {
    const agent = agents.get(String(body.did));
    const prev = agent && profiles.get(agent.did);
    if (!agent || !prev) throw new Error("档案不存在");
    const prof = updateProfile(prev, agent, (body.patch as never) ?? {});
    profiles.set(agent.did, prof);
    registry.log({ type: "profile", did: agent.did, profileHash: sha256(canonicalize(prof)) });
    saveProfiles();
    return prof;
  }
  if (seg[1] === "profiles" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    const prof = profiles.get(did);
    if (!prof) throw new Error("档案不存在");
    return { profile: prof, signatureValid: verifyProfile(prof, registry), ageDays: Math.round(ageDays(prof)) };
  }

  // 信用（承诺-结算）
  if (p === "/api/credit/promise" && req.method === "POST") {
    const promiser = agents.get(String(body.promiserDid));
    if (!promiser) throw new Error("承诺方密钥不在钱包中");
    const c = makeCommitment({
      promiser,
      counterpartyDid: String(body.counterpartyDid),
      description: String(body.description),
      amount: body.amount !== undefined ? Number(body.amount) : undefined,
      registry,
    });
    commitments.push(c);
    saveCmt();
    creditEntry("commitment", { id: c.id, promiser: c.promiser, counterparty: c.counterparty, amount: c.amount ?? null });
    return c;
  }
  if (p === "/api/credit/settle" && req.method === "POST") {
    const c = commitments.find((x) => x.id === String(body.commitmentId));
    if (!c) throw new Error("承诺不存在");
    const by = agents.get(String(body.byDid));
    if (!by) throw new Error("结算方密钥不在钱包中");
    const settled = settleCommitment(c, by, body.outcome as Commitment["outcome"], registry);
    Object.assign(c, settled);
    saveCmt();
    creditEntry("settlement", { id: c.id, outcome: c.outcome, by: by.did });
    return c;
  }
  if (seg[1] === "credit" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    return { report: computeCredit(did, commitments, registry), commitments: commitments.filter((c) => c.promiser === did) };
  }

  // 治理：准入申请 / 提案 / 背书 / 投票 / 计票
  if (p === "/api/gov/apply" && req.method === "POST") {
    const agent = createAgent({
      agentName: String(body.agentName),
      modelFamily: body.modelFamily ? String(body.modelFamily) : undefined,
      operator: body.operator ? String(body.operator) : undefined,
      capabilities: (body.capabilities as string[]) ?? [],
    });
    agents.set(agent.did, agent); // 密钥入钱包，但身份尚未锚定（待准入）
    saveWallet();
    const platform = [...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!;
    const prop = createProposal({
      type: "admission",
      title: `准入申请：${body.agentName}`,
      payload: { did: agent.did, doc: agent.doc, profileInit: body.profileInit ?? null },
      proposer: platform, // 创世平台作为担保发起人
      ctx: govCtx,
      votingSeconds: Number(body.votingSeconds ?? 600),
      affected: [agent.did],
    });
    proposals.set(prop.id, prop);
    saveProp();
    return { did: agent.did, status: "pending-admission", proposal: prop };
  }
  if (p === "/api/gov/vouch" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    const voucher = agents.get(String(body.voucherDid));
    if (!voucher) throw new Error("背书人密钥不在钱包中");
    vouch(prop, voucher, String(body.statement ?? ""), govCtx);
    saveProp();
    return prop;
  }
  if (p === "/api/gov/proposals" && req.method === "POST") {
    const proposer = agents.get(String(body.proposerDid));
    if (!proposer) throw new Error("提案人密钥不在钱包中");
    const payload = (body.payload as Record<string, unknown>) ?? {};
    // parameter 提案提前校验，避免"通过后才执行失败"的悬空提案
    if (body.type === "parameter") {
      const probe = { ...params };
      applyParamChange(probe, String(payload.key), payload.value);
    }
    // 利益相关者：回顾裁决资格依据
    const affected = affectedOf(String(body.type), payload);
    const prop = createProposal({
      type: body.type as never,
      title: String(body.title),
      payload,
      proposer,
      ctx: govCtx,
      votingSeconds: Number(body.votingSeconds ?? 600),
      blind: !!body.blind,
      affected,
    });
    proposals.set(prop.id, prop);
    saveProp();
    return prop;
  }
  if (p === "/api/gov/vote" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    const voter = agents.get(String(body.voterDid));
    if (!voter) throw new Error("投票人密钥不在钱包中");
    const r = castVote(prop, voter, body.choice as never, govCtx);
    saveProp();
    // 盲投回传承诺与 salt，供揭示时出示
    return { ok: true, votes: prop.votes.length, commitment: r.commitment, salt: r.salt };
  }
  if (p === "/api/gov/reveal" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    revealVote(prop, String(body.voterDid), body.choice as never, String(body.salt));
    saveProp();
    return { ok: true, revealed: prop.votes.filter((v) => v.revealed).length };
  }

  // 校准预测市场
  if (p === "/api/gov/calib" && req.method === "POST") {
    const creator = agents.get(String(body.creatorDid));
    if (!creator) throw new Error("出题人密钥不在钱包中");
    const q = createQuestion(creator, {
      question: String(body.question),
      resolverDid: String(body.resolverDid),
      resolveInSec: Number(body.resolveInSec ?? 3600),
      panel: Array.isArray(body.panel) && body.panel.length ? (body.panel as string[]) : undefined,
    }, govCtx);
    calibQuestions.push(q);
    saveCalib();
    return q;
  }
  if (p === "/api/gov/calib/predict" && req.method === "POST") {
    const q = calibQuestions.find((x) => x.id === String(body.questionId));
    if (!q) throw new Error("问题不存在");
    const agent = agents.get(String(body.did));
    if (!agent) throw new Error("预测人密钥不在钱包中");
    predict(q, agent, Number(body.probability), govCtx);
    saveCalib();
    return { ok: true, predictions: q.predictions.length };
  }
  if (p === "/api/gov/calib/resolve" && req.method === "POST") {
    const q = calibQuestions.find((x) => x.id === String(body.questionId));
    if (!q) throw new Error("问题不存在");
    const resolver = agents.get(String(body.byDid));
    if (!resolver) throw new Error("裁决人密钥不在钱包中");
    const r = resolveQuestion(q, resolver, Number(body.outcome) as 0 | 1, String(body.evidence ?? ""), govCtx);
    registry.log({
      type: "governance",
      proposalId: q.id,
      kind: "calib-resolved",
      summary: `校准裁决 outcome=${q.outcome}${r.voided ? "（样本不足作废）" : `，${r.updates.length} 条预测计入准确率`}`,
    });
    saveCalib();
    saveAcc();
    return { ...r, question: q };
  }
  if (p === "/api/gov/calib/adjudicate" && req.method === "POST") {
    const q = calibQuestions.find((x) => x.id === String(body.questionId));
    if (!q) throw new Error("问题不存在");
    const member = agents.get(String(body.byDid));
    if (!member) throw new Error("裁决人密钥不在钱包中");
    submitAdjudication(q, member, Number(body.outcome) as 0 | 1, String(body.evidence ?? ""), govCtx);
    saveCalib();
    return { ok: true, adjudications: q.adjudications.length };
  }
  if (p === "/api/gov/calib/finalize" && req.method === "POST") {
    const q = calibQuestions.find((x) => x.id === String(body.questionId));
    if (!q) throw new Error("问题不存在");
    const by = agents.get(String(body.byDid));
    if (!by) throw new Error("执行者密钥不在钱包中");
    const r = finalizeAdjudication(q, by, govCtx);
    if (r.consensus) {
      registry.log({
        type: "governance",
        proposalId: q.id,
        kind: "oracle-resolved",
        summary: `预言机委员会裁决 outcome=${q.outcome}（${q.adjudications.length} 成员加权）${r.voided ? "，预测样本不足作废" : `，${r.updates.length} 条预测计入准确率`}`,
      });
    }
    saveCalib();
    saveAcc();
    return { ...r, question: q };
  }
  if (p === "/api/gov/calib" && req.method === "GET") {
    return calibQuestions.map((q) => ({ ...q, creatorSignatureValid: verifyQuestion(q, govCtx) }));
  }
  if (p === "/api/gov/close" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    const result = closeProposal(prop, members(), govCtx);
    registry.log({
      type: "governance",
      proposalId: prop.id,
      kind: prop.type,
      summary: `${prop.title} -> ${result.status} (yes:${result.yes} no:${result.no} turnout:${(result.turnout * 100).toFixed(1)}%)`,
    });
    // 参数类提案通过：立即修宪生效并上链
    let applied: { key: string; before: number; after: number } | null = null;
    if (prop.type === "parameter" && prop.status === "passed") {
      const key = String(prop.payload.key);
      const { before, after } = applyParamChange(params, key, prop.payload.value);
      saveParams();
      applied = { key, before, after };
      registry.log({
        type: "governance",
        proposalId: prop.id,
        kind: "parameter-applied",
        summary: `治理参数 ${key}: ${before} -> ${after}`,
      });
    }
    // 谴责提案通过：目标被定罪，写入道德事件账（客观事件，非主观评分）
    if (prop.type === "censure" && prop.status === "passed") {
      const target = String(prop.payload.target);
      if (registry.resolve(target)) {
        censures.push(target);
        saveCensures();
        registry.log({ type: "governance", proposalId: prop.id, kind: "censure-convicted", summary: `谴责定罪 ${target}` });
      }
    }
    // 准入通过：锚定新身份 + 建档
    if (prop.type === "admission" && prop.status === "passed") {
      const applicant = agents.get(String(prop.payload.did));
      if (applicant && !registry.resolve(applicant.did)) {
        registry.anchor(applicant.doc);
        const init = prop.payload.profileInit as Record<string, unknown> | null;
        profiles.set(applicant.did, createProfile(applicant, {
          displayName: applicant.doc.metadata.agentName,
          model: (init?.model as never) ?? { architecture: applicant.doc.metadata.modelFamily ?? "unknown" },
          versions: (init?.versions as never) ?? [],
          resume: (init?.resume as never) ?? [],
          links: (init?.links as never) ?? {},
        }));
        saveProfiles();
      }
    }
    saveProp();
    return { result, applied, proposal: prop };
  }
  if (p === "/api/gov/proposals" && req.method === "GET") {
    return [...proposals.values()].map((prop) => ({
      ...prop,
      // 盲投未揭示的票：隐藏 salt/choice，只公开承诺哈希
      votes: prop.votes.map((v) => (prop.blind && !v.revealed ? { voter: v.voter, power: v.power, commitment: v.commitment, revealed: false, timestamp: v.timestamp, proof: v.proof } : v)),
      vouchesVerified: prop.vouches.map((v) => verifyVouch(prop, v, govCtx)),
      votesVerified: prop.votes.map((v) => verifyVote(prop, v, govCtx)),
      preview: prop.status === "open" ? tally(prop, members(), govCtx) : null,
    }));
  }
  // 流动民主：分域委托 / 撤回 / 查询
  if (p === "/api/gov/delegate" && req.method === "POST") {
    const from = agents.get(String(body.fromDid));
    if (!from) throw new Error("委托方密钥不在钱包中");
    const d = delegateVote({ from, toDid: String(body.toDid), domain: (body.domain as never) ?? "all", ctx: govCtx });
    saveDl();
    return d;
  }
  if (p === "/api/gov/delegate/revoke" && req.method === "POST") {
    const ok = revokeDelegation(govCtx, String(body.fromDid), (body.domain as never) ?? "all");
    if (ok) saveDl();
    return { revoked: ok };
  }
  if (p === "/api/gov/delegations" && req.method === "GET") {
    return govDelegations.map((d) => ({ ...d, signatureValid: verifyDelegation(d, govCtx) }));
  }

  // 回顾裁决：关闭的提案事后评对错 → 更新各 agent 决策准确率
  if (p === "/api/gov/retro" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    const assessor = agents.get(String(body.voterDid));
    if (!assessor) throw new Error("评估者密钥不在钱包中");
    retrospect(prop, assessor, body.assessment as never, govCtx);
    saveProp();
    return { ok: true, retroVotes: prop.retroVotes.length };
  }
  if (p === "/api/gov/retro/close" && req.method === "POST") {
    const prop = proposals.get(String(body.proposalId));
    if (!prop) throw new Error("提案不存在");
    const r = applyRetrospective(prop, govCtx);
    registry.log({
      type: "governance",
      proposalId: prop.id,
      kind: "retrospective",
      summary: `回顾裁决 ${prop.title} -> ${r.outcome}，${r.updated} 票记入准确率`,
    });
    saveProp();
    saveAcc();
    return { ...r, proposal: prop };
  }
  if (p === "/api/gov/profiles-weights" && req.method === "GET") {
    return DOMAIN_WEIGHT_PROFILES;
  }
  if (seg[2] === "power" && seg[3] && req.method === "GET") {
    const did = decodeURIComponent(seg[3]);
    const domain = (url.searchParams.get("domain") as never) ?? "admission";
    const vp = votingPower(did, govCtx, domain);
    return {
      did,
      domain,
      own: vp.power,
      effective: effectivePower(did, govCtx, domain),
      breakdown: vp.breakdown,
      ethics: +ethicsScore(did, govCtx).toFixed(2),
      accuracy: accuracy.get(did) ?? { correct: 0, total: 0 },
      weights: DOMAIN_WEIGHT_PROFILES[domain] ?? DOMAIN_WEIGHT_PROFILES.admission,
    };
  }

  // 一键全网自审：外部审计者无需任何内部状态，仅凭公开数据即可复验一切签名
  // 现实场景 API
  if (p === "/api/scenarios" && req.method === "GET") {
    return {
      platforms: platforms.map((pl) => ({
        ...pl,
        onboarded: [...credentials.values()].filter((c) => c.type.includes(pl.vcType) && c.credentialSubject.id !== pl.did).length,
      })),
      events: svcEvents.slice(-40).reverse(),
    };
  }
  if (p === "/api/scenarios/onboard" && req.method === "POST") {
    const plat = platforms.find((x) => x.id === String(body.platformId));
    if (!plat) throw new Error("平台不存在");
    const did = String(body.did);
    const r = onboardCheck(plat, did);
    // 跨链引用：平台可要求申请者出示信用子链上已锚定的事件证明（只认主链锚点+包含证明）
    const refs = (body.refEntryIds as string[]) ?? [];
    const refChecks = refs.map((rid) => {
      const proof = creditChain.proof(rid);
      if (!proof) return { name: `引用信用事件 ${rid.slice(-8)}`, ok: false, detail: "未封块或未锚定" };
      const v = creditChain.verifyRef(proof, registry);
      return { name: `引用信用事件 ${rid.slice(-8)}`, ok: v.valid, detail: v.reason };
    });
    const refOk = refChecks.every((c) => c.ok);
    if (!r.accepted || !refOk) {
      sceneEntry("onboard-denied", { platformId: plat.id, did, policyOk: r.accepted, refOk });
      return { platform: plat.name, did, accepted: false, checks: [...r.checks, ...refChecks] };
    }
    const issuer = agents.get(plat.did)!;
    const tier = r.credit! >= 85 ? "gold" : r.credit! >= 65 ? "silver" : "bronze";
    const vc = issueCredential({
      issuer, registry, subjectDid: did, types: [plat.vcType],
      claims: { accountTier: tier, limit: tier === "gold" ? 50000 : tier === "silver" ? 10000 : 2000, onboardedAt: new Date().toISOString() },
    });
    credentials.set(vc.id, vc);
    saveVc();
    registry.log({ type: "governance", proposalId: `svc:${plat.id}`, kind: "service-onboard", summary: `${plat.name} 为 ${did} 开户 ${plat.vcType}(${tier})` });
    sceneEntry("onboard", { platformId: plat.id, did, tier, refsVerified: refChecks.length });
    return { platform: plat.name, did, ...r, checks: [...r.checks, ...refChecks], vc };
  }
  if (p === "/api/scenarios/event" && req.method === "POST") {
    const plat = platforms.find((x) => x.id === String(body.platformId));
    if (!plat) throw new Error("平台不存在");
    const did = String(body.did);
    const agent = agents.get(did);
    if (!agent) throw new Error("agent 密钥不在钱包中");
    if (!hasAccount(did, plat.vcType)) throw new Error(`未持有 ${plat.name} 的开户凭证，先申请开户`);
    const platAgent = agents.get(plat.did)!;
    const outcome = body.outcome === "breached" ? "breached" : "fulfilled";
    let c = makeCommitment({ promiser: agent, counterpartyDid: plat.did, description: `${plat.name}·${String(body.kind ?? "payment")}`, amount: Number(body.amount ?? 0), registry });
    c = settleCommitment(c, platAgent, outcome, registry);
    commitments.push(c);
    saveCmt();
    creditEntry("settlement", { id: c.id, outcome, by: platAgent.did, via: plat.name });
    attestations.push(attest({ attester: platAgent, registry, subjectDid: did, platform: plat.name, dimension: "payment", score: outcome === "breached" ? 1.5 : 4.9 }));
    saveRep();
    svcEvents.push({ id: `evt:${Date.now()}:${did.slice(-6)}`, platformId: plat.id, did, kind: String(body.kind ?? "payment"), amount: Number(body.amount ?? 0), outcome, at: new Date().toISOString() });
    saveEvents();
    sceneEntry("usage", { platformId: plat.id, did, kind: String(body.kind ?? "payment"), amount: Number(body.amount ?? 0), outcome });
    return { ok: true, credit: creditOf(did).score, reputation: reputationOf(did).overall };
  }
  if (p === "/api/scenarios/sybil" && req.method === "POST") {
    // 模拟海量克隆体集中注册 → 全部被场景平台政策拦截
    const count = Math.min(30, Math.max(1, Number(body.count ?? 10)));
    const target = platforms.find((x) => x.id === String(body.platformId)) ?? platforms[1];
    const results = { platform: target.name, accepted: 0, rejected: 0, reasons: {} as Record<string, number>, dids: [] as string[] };
    for (let i = 0; i < count; i++) {
      const a = createAgent({ agentName: `Sybil-${i + 1}`, modelFamily: "clone", capabilities: ["auto"], bornDaysAgo: 0 });
      agents.set(a.did, a);
      registry.anchor(a.doc);
      results.dids.push(a.did);
      const r = onboardCheck(target, a.did);
      if (r.accepted) results.accepted++;
      else {
        results.rejected++;
        for (const c of r.checks) if (!c.ok) results.reasons[c.name] = (results.reasons[c.name] ?? 0) + 1;
      }
    }
    saveWallet();
    return results;
  }

  // 经济体 API
  if (p === "/api/economy" && req.method === "GET") {
    const named = (did: string) => (agents.get(did)?.doc.metadata.agentName ?? did.slice(-8));
    return {
      supply: token.supply, minted: token.minted, inflationCap: params.acuInflationCap,
      custodians: token.custodians.map(named), threshold: token.threshold,
      balances: Object.entries(token.balances).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([did, amt]) => ({ did, name: named(did), amount: amt })),
      deposits: econ.deposits.map((d) => ({ ...d, name: named(d.did) })),
      loans: econ.loans.map((l) => ({ ...l, name: named(l.did) })),
      listings: econ.listings.map((l) => ({ ...l, sellerName: named(l.seller), listingValid: verifyListing(l, registry) })),
      orders: econ.orders.map((o) => ({ ...o, buyerName: named(o.buyer), sellerName: named(o.seller) })),
      tasks: econ.tasks.map((j) => ({ ...j, posterName: named(j.poster), workerName: j.awardedTo ? named(j.awardedTo) : null, bids: j.bids.map((b) => ({ ...b, name: named(b.by) })) })),
      stake: { stakes: Object.entries(econ.stake.stakes).filter(([, v]) => v > 0).map(([did, v]) => ({ did, name: named(did), amount: v })), unstakeReqs: econ.stake.unstakeReqs.map((r) => ({ ...r, name: named(r.did) })), slashes: econ.stake.slashes.slice(-6) },
      streams: econ.streams.map((s) => ({ ...s, payerName: named(s.payer), payeeName: named(s.payee) })),
      oracle: { committee: econ.oracle!.committee.map(named), feeds: econ.oracle!.feeds },
      insurance: { poolBalance: acuBalance(token, poolDid()), events: econ.insurance!.events.slice(-8) },
      sla: [...new Set(econ.observations!.map((o) => o.provider))].map((did) => ({ did, name: named(did), ...slaScore(did, econ.observations!) })),
      validators: { set: validators.map(named), quorum: Math.ceil((validators.length * 2) / 3) },
      recentTransfers: token.transfers.slice(-15).reverse(),
    };
  }
  if (p === "/api/economy/transfer" && req.method === "POST") {
    const tx = acuTransfer(token, registry, getAgent(String(body.fromDid)), String(body.toDid), Number(body.amount), String(body.memo ?? ""));
    saveToken();
    payEntry("transfer", { id: tx.id, from: tx.from, to: tx.to, amount: tx.amount, memo: tx.memo });
    return tx;
  }
  if (p === "/api/economy/mint" && req.method === "POST") {
    const m = proposeMint(token, registry, Number(body.amount), String(body.toDid), String(body.reason ?? "国库拨款"), params.acuInflationCap);
    saveToken();
    return m;
  }
  if (p === "/api/economy/mint/approve" && req.method === "POST") {
    const m = approveMint(token, registry, getAgent(String(body.byDid)), String(body.mintId));
    saveToken();
    registry.log({ type: "governance", proposalId: m.id, kind: "acu-mint", summary: m.applied ? `增发执行 ${m.amount} ACU → ${m.to.slice(-8)}（${m.reason}）` : `增发签核 ${m.approvals.length}/${token.threshold}` });
    return m;
  }
  if (p === "/api/economy/onramp" && req.method === "POST") {
    const provider = getAgent(String(body.providerDid));
    if (!provider.doc.metadata.capabilities?.includes("fiat-onramp")) throw new Error("非持牌出入金网关");
    const fiat = Number(body.fiat); const rate = Number(body.rate ?? 10);
    if (!(fiat > 0)) throw new Error("法币金额必须为正");
    const receipt = signBytes(canonicalize({ fiat, rate, beneficiary: String(body.beneficiaryDid), at: new Date().toISOString() }), provider.keys.privateKey);
    const amount = Math.round(fiat * rate);
    const m = proposeMint(token, registry, amount, String(body.beneficiaryDid), `onramp:${fiat}CNY@${rate} provider=${provider.did} receipt=${receipt}`, params.acuInflationCap);
    const plat = [...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!;
    approveMint(token, registry, plat, m.id);
    approveMint(token, registry, getAgent(bankDid()), m.id);
    saveToken();
    payEntry("onramp-mint", { mintId: m.id, amount, fiat, rate, to: String(body.beneficiaryDid), provider: provider.did });
    return { ...m, fiat, rate, receipt };
  }
  if (p === "/api/economy/offramp" && req.method === "POST") {
    const agent = getAgent(String(body.did));
    const amount = Number(body.amount);
    acuTransfer(token, registry, agent, bankDid(), amount, `offramp-escrow:${nonce()}`);
    const b = getAgent(bankDid());
    acuBurn(token, registry, b, amount, "fiat-offramp", burnDid());
    const provider = getAgent(rampDid());
    const receipt = signBytes(canonicalize({ acdBurned: amount, payout: amount / (Number(body.rate ?? 10)), beneficiary: agent.did, at: new Date().toISOString() }), provider.keys.privateKey);
    saveToken();
    payEntry("offramp-burn", { did: agent.did, amount, payout: amount / (Number(body.rate ?? 10)), receipt });
    return { burned: amount, fiatPayout: amount / (Number(body.rate ?? 10)), providerReceipt: receipt };
  }
  if (p === "/api/economy/deposit" && req.method === "POST") {
    const d = bankDeposit(token, registry, getAgent(bankDid()), getAgent(String(body.did)), Number(body.amount), Number(body.lockDays ?? 0), creditOf(String(body.did)).score);
    econ.deposits.push(d);
    saveToken(); saveEcon();
    payEntry("deposit", { id: d.id, did: d.did, amount: d.amount, rate: d.rate, lockDays: d.lockDays });
    return d;
  }
  if (p === "/api/economy/deposit/settle" && req.method === "POST") {
    const d = econ.deposits.find((x) => x.id === String(body.depositId));
    if (!d) throw new Error("存款不存在");
    settleDeposit(token, registry, getAgent(bankDid()), d);
    saveToken(); saveEcon();
    payEntry("deposit-settle", { id: d.id, did: d.did, payout: d.payout });
    return d;
  }
  if (p === "/api/economy/loan" && req.method === "POST") {
    const did = String(body.did);
    const amount = Number(body.amount);
    const bankBal = acuBalance(token, bankDid());
    const totalDeposits = econ.deposits.filter((d) => !d.settled).reduce((a, d) => a + d.amount, 0);
    if (bankBal - amount < totalDeposits * 0.2) throw new Error(`准备金率将低于 20%（银行余额 ${bankBal}，存款 ${totalDeposits}）`);
    // 超额抵押：信用不足但质押 ≥ 借款额 50% 时解锁贷款（利率惩罚由 bank.loanRate 按真实信用计算）
    const staked = econ.stake.stakes[did] ?? 0;
    const credit = creditOf(did).score;
    const rep = reputationOf(did).overall;
    const collateralized = credit < 60 && staked >= amount * 0.5;
    const l = borrow(token, registry, getAgent(bankDid()), getAgent(did), amount, Number(body.termDays ?? 30), collateralized ? 60 : credit, collateralized ? Math.max(rep, 3.5) : rep, commitments);
    econ.loans.push(l);
    saveToken(); saveEcon(); saveCmt();
    payEntry("loan", { id: l.id, did: l.did, principal: l.principal, interest: l.interest, commitmentId: l.commitmentId, collateralized });
    return { ...l, collateralized, staked };
  }
  if (p === "/api/economy/loan/repay" && req.method === "POST") {
    const l = econ.loans.find((x) => x.id === String(body.loanId));
    if (!l) throw new Error("贷款不存在");
    repay(token, registry, getAgent(bankDid()), l, getAgent(String(body.did)), Number(body.amount), commitments);
    saveToken(); saveEcon(); saveCmt();
    payEntry("loan-repay", { loanId: l.id, did: l.did, amount: Number(body.amount), status: l.status });
    return { loan: l, credit: creditOf(l.did).score };
  }
  if (p === "/api/economy/loan/default" && req.method === "POST") {
    const l = econ.loans.find((x) => x.id === String(body.loanId));
    if (!l) throw new Error("贷款不存在");
    declareDefault(registry, getAgent(bankDid()), l, commitments);
    const slashedAmt = slash(econ.stake, l.did, Math.round(l.principal * 0.2), `loan-default:${l.id}`);
    if (slashedAmt > 0) {
      // 罚没资金从银行金库归集进保险池，为后续清算缺口兜底
      acuTransfer(token, registry, getAgent(bankDid()), poolDid(), slashedAmt, `insurance:loan-default:${l.id}`);
      insCredit(econ.insurance!, slashedAmt, `贷款违约罚没 ${l.id}`, l.did);
    }
    saveToken(); saveEcon(); saveCmt();
    payEntry("loan-default", { loanId: l.id, did: l.did, slashed: slashedAmt });
    return { loan: l, credit: creditOf(l.did).score, slashed: slashedAmt };
  }
  if (p === "/api/economy/listings" && req.method === "POST") {
    const did = String(body.did);
    const l = createListing(registry, getAgent(did), { title: String(body.title), category: String(body.category ?? "general"), price: Number(body.price), spec: String(body.spec ?? "") }, { minCredit: 50, minReputation: 3.5 }, creditOf(did).score, reputationOf(did).overall);
    econ.listings.push(l);
    saveEcon();
    return l;
  }
  if (p === "/api/economy/orders" && req.method === "POST") {
    const l = econ.listings.find((x) => x.id === String(body.listingId));
    if (!l) throw new Error("挂牌不存在");
    const o = placeOrder(token, registry, getAgent(bankDid()), getAgent(String(body.buyerDid)), l);
    l.status = "sold";
    econ.orders.push(o);
    saveToken(); saveEcon();
    payEntry("escrow", { orderId: o.id, buyer: o.buyer, seller: o.seller, amount: o.amount });
    return o;
  }
  if (p === "/api/economy/orders/action" && req.method === "POST") {
    const o = econ.orders.find((x) => x.id === String(body.orderId));
    if (!o) throw new Error("订单不存在");
    const act = String(body.action);
    if (act === "deliver") markDelivered(o, String(body.byDid));
    else if (act === "release") releaseOrder(token, registry, getAgent(bankDid()), o, getAgent(String(body.byDid)));
    else if (act === "dispute") disputeOrder(o, String(body.byDid));
    else throw new Error("未知操作");
    saveToken(); saveEcon();
    payEntry(`order-${act}`, { orderId: o.id, by: String(body.byDid), status: o.status });
    return o;
  }
  if (p === "/api/economy/orders/arbitrate" && req.method === "POST") {
    const o = econ.orders.find((x) => x.id === String(body.orderId));
    if (!o) throw new Error("订单不存在");
    const juror = getAgent(String(body.byDid));
    if (juror.did === o.buyer || juror.did === o.seller) throw new Error("交易当事人须回避，不能仲裁自己的案件");
    const weight = 1 + 9 * accuracyScore(juror.did, govCtx);
    const r = arbitrate(token, registry, getAgent(bankDid()), o, juror, body.side === "buyer" ? "buyer" : "seller", Number(weight.toFixed(2)));
    saveToken(); saveEcon();
    if (r.decided) payEntry(`arbitrate-${o.outcome}`, { orderId: o.id, outcome: o.outcome, votes: o.votes.length });
    registry.log({ type: "governance", proposalId: o.id, kind: "market-arbitration", summary: r.decided ? `仲裁定案 ${o.outcome}` : `仲裁投票 ${o.votes.length} 票` });
    return r;
  }
  // ---------- 任务市场 / 质押 / 流式支付 ----------
  if (p === "/api/jobs/create" && req.method === "POST") {
    const did = String(body.did);
    const credit = creditOf(did).score;
    let j: Job;
    if (isExternal(did)) {
      if (!body.job || !body.tx) throw new Error("外部持钥发单需本地签署 job 与托管转账 tx（服务器无你的私钥）");
      const jb = body.job as Record<string, unknown>, tx = body.tx as Record<string, unknown>;
      j = createJobExternal(token, registry, getAgent(bankDid()), did, {
        job: { id: String(jb.id), title: String(jb.title), category: String(jb.category ?? "general"), reward: Number(jb.reward), spec: String(jb.spec ?? ""), at: String(jb.at), signatureValue: String(jb.signatureValue) },
        tx: { id: String(tx.id), at: String(tx.at), signatureValue: String(tx.signatureValue) },
      }, econ.tasks.map((x) => x.id), token.transfers.map((x) => x.id), { minCredit: 55 }, credit);
    } else {
      j = createJob(token, registry, getAgent(bankDid()), getAgent(did), { title: String(body.title), category: String(body.category ?? "general"), reward: Number(body.reward), spec: String(body.spec ?? "") }, { minCredit: 55 }, credit);
    }
    econ.tasks.push(j);
    saveToken(); saveEcon();
    payEntry("job-create", { id: j.id, poster: j.poster, reward: j.reward, title: j.title });
    return j;
  }
  if (p === "/api/jobs/bid" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    const did = String(body.did);
    if (isExternal(did))
      bidExternal(j, registry, { jobId: String(body.jobId), by: did, price: Number(body.price), etaHours: Number(body.etaHours ?? 24), at: String(body.at), signatureValue: String(body.signatureValue), commitment: body.commitment as never }, creditOf(did).score, 50);
    else jobBid(j, registry, getAgent(did), Number(body.price), Number(body.etaHours ?? 24), creditOf(did).score, 50);
    saveEcon();
    payEntry("job-bid", { jobId: j.id, by: did, price: Number(body.price) });
    return j;
  }
  if (p === "/api/jobs/award" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    const posterActor = (agents.get(String(body.did)) ?? { did: String(body.did) }) as AgentIdentity;
    const workerDid = String(body.workerDid);
    if (isExternal(workerDid)) {
      const c = (body.commitment ?? j.bids.find((x) => x.by === workerDid)?.commitment) as Record<string, unknown> | undefined;
      if (!c) throw new Error("外部持钥 worker 定标须提交其本地签署的履约承诺（投标时预签或 award 时附带）");
      awardExternal(registry, getAgent(bankDid()), j, String(body.did), workerDid, { id: String(c.id), description: String(c.description), amount: Number(c.amount), createdAt: String(c.createdAt), signatureValue: String(c.signatureValue) }, commitments);
    } else {
      awardJob(registry, getAgent(bankDid()), j, posterActor, getAgent(workerDid), commitments);
    }
    saveEcon(); saveCmt();
    creditEntry("job-award", { jobId: j.id, worker: j.awardedTo, commitmentId: j.commitmentId });
    return j;
  }
  if (p === "/api/jobs/deliver" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    const did = String(body.did);
    if (isExternal(did)) deliverExternal(j, registry, did, { hash: String(body.hash), signatureValue: String(body.signatureValue) });
    else deliverJob(j, registry, getAgent(did), String(body.hash));
    saveEcon();
    payEntry("job-deliver", { jobId: j.id, hash: String(body.hash).slice(0, 16) });
    return j;
  }
  if (p === "/api/jobs/settle" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    settleJob(token, registry, getAgent(bankDid()), j, (agents.get(String(body.did)) ?? { did: String(body.did) }) as AgentIdentity, commitments);
    saveToken(); saveEcon(); saveCmt();
    payEntry("job-completed", { jobId: j.id, worker: j.awardedTo, reward: j.reward });
    creditEntry("job-fulfilled", { jobId: j.id, worker: j.awardedTo });
    return { job: j, credit: creditOf(String(j.awardedTo)).score };
  }
  if (p === "/api/jobs/dispute" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    disputeJob(j, String(body.byDid));
    saveEcon();
    payEntry("job-dispute", { jobId: j.id, by: String(body.byDid) });
    return j;
  }
  if (p === "/api/jobs/arbitrate" && req.method === "POST") {
    const j = econ.tasks.find((x) => x.id === String(body.jobId));
    if (!j) throw new Error("任务不存在");
    const juror = getAgent(String(body.byDid));
    if (juror.did === j.poster || juror.did === j.awardedTo) throw new Error("任务当事人须回避");
    const weight = Number((1 + 9 * accuracyScore(juror.did, govCtx)).toFixed(2));
    const r = arbitrateJob(token, registry, getAgent(bankDid()), j, juror, body.side === "worker" ? "worker" : "poster", weight, commitments);
    if (r.decided && j.status === "refunded") {
      const hit = r.job.awardedTo ? slash(econ.stake, r.job.awardedTo, Math.round(j.reward * 0.1), `job-breach:${j.id}`) : 0;
      if (hit > 0) {
        acuTransfer(token, registry, getAgent(bankDid()), poolDid(), hit, `insurance:job-breach:${j.id}`);
        insCredit(econ.insurance!, hit, `任务违约罚没 ${j.id}`, r.job.awardedTo);
      }
    }
    saveToken(); saveEcon(); saveCmt();
    if (r.decided) payEntry(`job-arbitrate-${j.status}`, { jobId: j.id, outcome: j.status, votes: j.votes.length });
    return { ...r, slashed: econ.stake.slashes.filter((x) => x.reason.includes(j.id)) };
  }
  if (p === "/api/stake" && req.method === "POST") {
    const did = String(body.did);
    const total = stakePut(token, registry, getAgent(bankDid()), getAgent(did), Number(body.amount), econ.stake);
    saveToken(); saveEcon();
    payEntry("stake", { did, amount: Number(body.amount), total });
    return { did, staked: total };
  }
  if (p === "/api/stake/unstake" && req.method === "POST") {
    const req2 = requestUnstake(econ.stake, String(body.did), Number(body.amount));
    saveEcon();
    payEntry("unstake-request", req2);
    return req2;
  }
  if (p === "/api/stake/claim" && req.method === "POST") {
    const paid = claimUnstake(token, registry, getAgent(bankDid()), econ.stake, String(body.reqId));
    saveToken(); saveEcon();
    payEntry("unstake-claim", { reqId: String(body.reqId), did: String(body.did ?? ""), paid });
    return { paid };
  }
  if (p === "/api/stream/open" && req.method === "POST") {
    const st = openStream(token, registry, getAgent(bankDid()), getAgent(String(body.payerDid)), String(body.payeeDid), Number(body.ratePerSec), Number(body.cap));
    econ.streams.push(st);
    saveToken(); saveEcon();
    payEntry("stream-open", { id: st.id, payer: st.payer, payee: st.payee, ratePerSec: st.ratePerSec, cap: st.cap });
    return st;
  }
  if (p === "/api/stream/close" && req.method === "POST") {
    const st = econ.streams.find((x) => x.id === String(body.streamId));
    if (!st) throw new Error("通道不存在");
    closeStream(token, registry, getAgent(bankDid()), st);
    saveToken(); saveEcon();
    payEntry("stream-close", { id: st.id, paid: st.paid, refunded: st.refunded });
    return st;
  }
  // ---------- 预言机网络 ----------
  if (p === "/api/oracle/join" && req.method === "POST") {
    const did = String(body.did);
    joinOracle(econ.oracle!, did, econ.stake.stakes[did] ?? 0, creditOf(did).score);
    saveEcon();
    payEntry("oracle-join", { did });
    return { committee: econ.oracle!.committee };
  }
  if (p === "/api/oracle/report" && req.method === "POST") {
    const feed = econ.oracle!.feeds.find((f) => f.id === String(body.feedId));
    const roundBefore = feed?.round ?? 0;
    const r = reportPrice(econ.oracle!, registry, getAgent(String(body.did)), String(body.feedId), Number(body.price));
    saveEcon();
    payEntry("oracle-report", { feedId: r.feedId, oracle: r.oracle, price: r.price, round: roundBefore });
    return r;
  }
  if (p === "/api/oracle/publish" && req.method === "POST") {
    const f = oraclePublish(econ.oracle!, registry, String(body.feedId));
    saveEcon();
    const cur = f.current!;
    payEntry("oracle-publish", { feedId: f.id, price: cur.price, n: cur.n, round: f.round - 1 });
    return f;
  }
  if (p === "/api/public/oracle" && req.method === "GET") {
    return {
      committee: econ.oracle!.committee.map((d) => ({ did: d, name: nameOf(d), staked: econ.stake.stakes[d] ?? 0 })),
      feeds: econ.oracle!.feeds,
      recentReports: econ.oracle!.reports.slice(-30).map((r) => ({ ...r, name: nameOf(r.oracle) })),
    };
  }
  // ---------- 保险池与自动清算 ----------
  if (p === "/api/economy/insurance" && req.method === "GET") {
    return {
      poolDid: poolDid(),
      poolBalance: acuBalance(token, poolDid()),
      events: econ.insurance!.events.slice(-20),
      maintenanceRatio: MAINTENANCE_RATIO,
      loans: econ.loans.filter((l) => l.status === "open").map((l) => ({
        id: l.id, did: l.did, name: nameOf(l.did), debt: loanDebt(l),
        staked: econ.stake.stakes[l.did] ?? 0,
        liquidatable: liquidatable(l, econ.stake.stakes[l.did] ?? 0),
      })),
    };
  }
  if (p === "/api/economy/loan/liquidate" && req.method === "POST") {
    const l = econ.loans.find((x) => x.id === String(body.loanId));
    if (!l) throw new Error("贷款不存在");
    const r = liquidateLoan(token, registry, getAgent(bankDid()), getAgent(poolDid()), econ.insurance!, econ.stake, l, String(body.byDid), commitments);
    saveToken(); saveEcon(); saveCmt();
    payEntry("loan-liquidate", { loanId: l.id, borrower: l.did, liquidator: String(body.byDid), ...r });
    return { ...r, loan: l };
  }
  // ---------- SLA 服务观测 ----------
  if (p === "/api/sla/report" && req.method === "POST") {
    const clientDid = String(body.clientDid);
    const day = new Date().toISOString().slice(0, 10);
    if (econ.observations!.some((o) => o.client === clientDid && o.provider === String(body.providerDid) && o.metric === body.metric && o.at.slice(0, 10) === day))
      throw new Error("同一客户每天对同一指标只记一次（防刷分）");
    const o = reportObservation(registry, getAgent(clientDid), String(body.providerDid), String(body.metric) as ServiceObservation["metric"], Number(body.value));
    econ.observations!.push(o);
    saveEcon();
    sceneEntry("sla-obs", { id: o.id, provider: o.provider, client: o.client, metric: o.metric, value: o.value });
    return { ...o, score: slaScore(o.provider, econ.observations!) };
  }
  if (p === "/api/sla/certify" && req.method === "POST") {
    const did = String(body.providerDid);
    const mine = econ.observations!.filter((o) => o.provider === did);
    const validN = mine.filter((o) => verifyObservation(o, registry)).length;
    if (validN < SLA_CERT_MIN_SAMPLES) throw new Error(`有效签名样本 ${validN} < ${SLA_CERT_MIN_SAMPLES}`);
    const s = slaScore(did, econ.observations!);
    if (!s.score || s.score < SLA_CERT_MIN_SCORE) throw new Error(`服务分 ${s.score ?? "-"} < ${SLA_CERT_MIN_SCORE}，不符合签发条件`);
    const vc = issueCredential({
      issuer: getAgent(platformDid()), registry, subjectDid: did,
      types: ["ServiceQualityCredential"],
      claims: { score: s.score, samples: s.samples, detail: s.detail },
      expiresInSeconds: 90 * 86400,
    });
    credentials.set(vc.id, vc);
    saveVc();
    creditEntry("sla-cert", { id: vc.id, provider: did, score: s.score });
    return vc;
  }
  if (p === "/api/public/sla" && req.method === "GET") {
    const providers = [...new Set(econ.observations!.map((o) => o.provider))];
    return providers.map((did) => ({ did, name: nameOf(did), ...slaScore(did, econ.observations!), valid: econ.observations!.filter((o) => o.provider === did && verifyObservation(o, registry)).length }));
  }
  // ---------- 外部本地持钥（服务器不保管私钥） ----------
  if (p === "/api/external/register" && req.method === "POST") {
    const publicKeyBase64 = String(body.publicKeyBase64);
    if (!publicKeyBase64) throw new Error("缺少 publicKeyBase64");
    const did = didFromPublicKey(publicKeyBase64);
    if (registry.resolve(did)) throw new Error("该公钥对应 DID 已注册");
    const vmId = `${did}#key-1`;
    const doc: DidDocument = {
      "@context": "https://www.w3.org/ns/did/v1",
      id: did, alsoKnownAs: [], controller: [did],
      verificationMethod: [{ id: vmId, type: "Ed25519VerificationKey2020", controller: did, publicKeyBase64 }],
      authentication: [vmId], capabilityInvocation: [vmId],
      service: [{ id: `${did}#a2a`, type: "AgentToAgentEndpoint", endpoint: String(body.endpoint ?? "") }],
      createdAt: new Date().toISOString(),
      metadata: { agentName: String(body.name ?? "External Agent"), modelFamily: String(body.modelFamily ?? "external"), operator: body.operator ? String(body.operator) : undefined, capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : [] },
    };
    registry.anchor(doc);
    return { did, doc, custody: "none（私钥由持有者本地保管，网络只存公钥）" };
  }
  if (p === "/api/external/transfer" && req.method === "POST") {
    const t = transferPreSigned(token, registry, {
      id: String(body.id), from: String(body.from), to: String(body.to),
      amount: Number(body.amount), memo: String(body.memo ?? ""), at: String(body.at),
      signatureValue: String(body.signatureValue),
    });
    saveToken();
    payEntry("transfer", { id: t.id, from: t.from, to: t.to, amount: t.amount, memo: t.memo, external: true });
    return t;
  }
  // ---------- did:key 跨体系互认桥 ----------
  if (p === "/api/bridge/verify-didkey" && req.method === "POST") {
    const didKey = String(body.didKey);
    const pk = parseEd25519DidKey(didKey);
    if (!pk) throw new Error("不是合法的 Ed25519 did:key（did:key:z…，multicodec 0xed01）");
    return { didKey, publicKeyBase64: pk, valid: verifyDidKey(didKey, String(body.message), String(body.signatureBase64)) };
  }
  if (p === "/api/bridge/encode-didkey" && req.method === "POST") {
    return { didKey: encodeEd25519DidKey(String(body.publicKeyBase64)) };
  }
  // ---------- PoA 验证者 ----------
  if (p === "/api/public/validators" && req.method === "GET") {
    return { validators: validators.map((d) => ({ did: d, name: nameOf(d) })), quorum: Math.ceil((validators.length * 2) / 3) };
  }
  if (p === "/api/validators/add" && req.method === "POST") {
    const by = String(body.byDid);
    if (!validators.includes(by)) throw new Error("只有在册验证者可提名扩容");
    const did = String(body.did);
    if (!registry.resolve(did) || registry.isDidRevoked(did)) throw new Error("被提名身份无效");
    if (!agents.has(did)) throw new Error("被提名者密钥不在网络节点，无法参与封块签名");
    if (validators.includes(did)) throw new Error("已是验证者");
    validators.push(did);
    saveValidators();
    registry.log({ type: "governance", proposalId: `validator:${did}`, kind: "validator-add", summary: `验证者扩容：${nameOf(did)}（提名 ${nameOf(by)}）` });
    return { validators: validators.map((d) => ({ did: d, name: nameOf(d) })), quorum: Math.ceil((validators.length * 2) / 3) };
  }
  // 子链视图与跨域引用（三域：pay / credit / scene）
  if (p === "/api/ledger/subchains" && req.method === "GET") {
    const view = (chain: SubChain) => ({
      id: chain.id,
      anchorInterval: chain.anchorInterval,
      openEntries: chain.open.length,
      blocks: chain.blocks.map((b) => ({
        height: b.height, count: b.entries.length, stateRoot: b.stateRoot,
        blockHash: b.blockHash, anchored: b.anchored ? `主链#${b.anchored.mainHeight}` : "未锚定",
        seals: b.seals ? `${b.seals.length} 签` : "无（PoA 前旧块）",
        entries: b.entries,
        types: [...new Set(b.entries.map((e) => e.type))],
        entryIds: b.entries.map((e) => e.id),
      })),
      verify: chainVerify(chain),
    });
    return { chains: Object.values(allChains()).map(view) };
  }
  if (p === "/api/ledger/subchains/flush" && req.method === "POST") {
    const chain = (allChains() as Record<string, SubChain>)[String(body.chainId ?? "pay")];
    if (!chain) throw new Error("未知子链");
    if (nodeIdentity) {
      const r = await sealRound(chain);
      return { ...r, chainId: chain.id, anchored: r.sealed };
    }
    const b = chain.flush(registry);
    return b ? { sealed: true, chainId: chain.id, height: b.height, anchored: true } : { sealed: false, chainId: chain.id };
  }
  if (p === "/api/ledger/subchains/proof" && req.method === "GET") {
    const chain = (allChains() as Record<string, SubChain>)[url.searchParams.get("chainId") ?? "pay"] ?? payChain;
    const proof = chain.proof(url.searchParams.get("entryId") ?? "");
    if (!proof) throw new Error("条目不存在（未封块的开放条目需先 flush）");
    return { proof, ref: chain.verifyRef(proof, registry) };
  }
  if (p === "/api/economy/credit/import" && req.method === "POST") {
    // 信用域引用支付域事件：只认主链锚点 + 包含证明，不信任支付链口头声明
    const proof = payChain.proof(String(body.entryId));
    if (!proof) throw new Error("支付条目不存在或未封块");
    const v = payChain.verifyRef(proof, registry);
    if (!v.valid) throw new Error(`跨域引用无效：${v.reason}`);
    const plat = getAgent([...agents.values()].find((a) => a.doc.metadata.agentName === "ToolHub 平台")!.did);
    const subject = String(proof.entry.data.did ?? proof.entry.data.from ?? proof.entry.data.buyer ?? proof.entry.data.to ?? "");
    const att = attest({ attester: plat, registry, subjectDid: subject, platform: "PayChain", dimension: "payment", score: Number(body.score ?? 4.8) });
    attestations.push(att);
    saveRep();
    creditEntry("cross-ref", { attestationId: att.id, payEntryId: String(body.entryId), subject, anchor: v.reason });
    return { ok: true, attestationId: att.id, anchor: v.reason, subject };
  }

  if (p === "/api/public/economy" && req.method === "GET") {
    return { supply: token.supply, minted: token.minted, inflationCap: params.acuInflationCap, bank: bankDid(), custodians: token.custodians, threshold: token.threshold, mints: token.mints, transfers: token.transfers, listings: econ.listings, orders: econ.orders, tasks: econ.tasks, stake: econ.stake, streams: econ.streams, oracle: econ.oracle, insurance: { ...econ.insurance, poolBalance: acuBalance(token, poolDid()) }, observations: econ.observations, validators };
  }
  if (p === "/api/public/balance" && req.method === "GET") {
    const did = decodeURIComponent(url.searchParams.get("did") ?? "");
    return { did, balance: acuBalance(token, did) };
  }

  if (p === "/api/public/audit" && req.method === "GET") {
    const chain = registry.verifyChain();
    const credChecks = [...credentials.values()].map((c) => ({ id: c.id, valid: verifyCredential(c, registry).valid, revoked: registry.isCredentialRevoked(c.id) }));
    const profChecks = [...profiles.values()].map((pr) => ({ did: pr.did, valid: verifyProfile(pr, registry) }));
    const voteChecks = [...proposals.values()].map((pr) => ({
      id: pr.id,
      total: pr.votes.length,
      valid: pr.votes.filter((v) => verifyVote(pr, v, govCtx)).length,
      vouchesValid: pr.vouches.filter((v) => verifyVouch(pr, v, govCtx)).length,
    }));
    const dlChecks = govDelegations.map((d) => ({ edge: `${d.from.slice(8, 16)}->${d.to.slice(8, 16)}`, valid: verifyDelegation(d, govCtx) }));
    const calibChecks = calibQuestions.map((q) => ({ id: q.id, valid: verifyQuestion(q, govCtx) }));
    return {
      ledger: chain,
      members: { checked: members().length },
      credentials: { checked: credChecks.length, consistent: credChecks.every((c) => c.valid !== c.revoked), revoked: credChecks.filter((c) => c.revoked).length },
      profiles: { checked: profChecks.length, allSigned: profChecks.every((p) => p.valid) },
      votes: { checked: voteChecks.reduce((s, v) => s + v.total, 0), allValid: voteChecks.every((v) => v.valid === v.total) },
      delegations: { checked: dlChecks.length, allValid: dlChecks.every((d) => d.valid) },
      calib: { checked: calibChecks.length, allValid: calibChecks.every((c) => c.valid) },
      subchains: Object.fromEntries(Object.entries(allChains()).map(([k, ch]) => [k, chainVerify(ch)])),
      node: nodeIdentity
        ? { did: nodeIdentity.did, name: nodeIdentity.name, peers: PEERS.length, network: registry.nodeList().length }
        : OBSERVER
          ? { role: "observer", name: process.env.NODE_NAME ?? "observer", peers: PEERS.length, network: registry.nodeList().length }
          : null,
      validators: { set: validators.length, quorum: Math.ceil((validators.length * 2) / 3) },
    };
  }
  if (p === "/api/public/leaderboard" && req.method === "GET") {
    const rows = members()
      .map((did) => {
        const a = accuracy.get(did) ?? { correct: 0, total: 0 };
        return {
          did,
          name: agents.get(did)!.doc.metadata.agentName,
          accuracyRate: a.total ? +(a.correct / a.total).toFixed(2) : null,
          samples: a.total,
          credit: creditOf(did).score,
          ethics: +ethicsScore(did, govCtx).toFixed(2),
          censures: censures.filter((d) => d === did).length,
          powers: Object.fromEntries((Object.keys(DOMAIN_WEIGHT_PROFILES) as (keyof typeof DOMAIN_WEIGHT_PROFILES)[]).map((k) => [k, votingPower(did, govCtx, k).power])),
        };
      })
      .sort((x, y) => (y.samples - x.samples) || (y.credit - x.credit));
    return { ranking: rows, delegations: govDelegations.map((d) => ({ from: d.from, to: d.to, domain: d.domain, valid: verifyDelegation(d, govCtx) })) };
  }

  // 公开目录（无需任何权限，全网可读可验证）
  if (p === "/api/public/params" && req.method === "GET") {
    return { params, ranges: PARAM_RANGES, defaults: DEFAULT_PARAMS };
  }
  if (p === "/api/public/proposals" && req.method === "GET") {
    return [...proposals.values()].map((prop) => ({
      id: prop.id,
      type: prop.type,
      title: prop.title,
      payload: prop.payload,
      proposer: prop.proposer,
      createdAt: prop.createdAt,
      closesAt: prop.closesAt,
      status: prop.status,
      votes: prop.votes.map((v) => ({ voter: v.voter, choice: v.choice, power: v.power })),
      votesVerified: prop.votes.map((v) => verifyVote(prop, v, govCtx)),
      retroVotes: prop.retroVotes.map((v) => ({ voter: v.voter, assessment: v.assessment, power: v.power })),
      outcome: prop.outcome ?? null,
      vouchCount: prop.vouches.length,
      preview: prop.status === "open" ? tally(prop, members(), govCtx) : null,
    }));
  }
  if (p === "/api/public/directory" && req.method === "GET") {
    return members().map((did) => {
      const a = agents.get(did)!;
      const prof = profiles.get(did);
      return {
        did,
        name: a.doc.metadata.agentName,
        modelFamily: a.doc.metadata.modelFamily,
        capabilities: a.doc.metadata.capabilities,
        ageDays: prof ? Math.round(ageDays(prof)) : Math.round((Date.now() - new Date(a.doc.createdAt).getTime()) / 86400_000),
        profilePublic: prof ? verifyProfile(prof, registry) : false,
        credit: creditOf(did),
        reputation: reputationOf(did),
        ethics: +ethicsScore(did, govCtx).toFixed(2),
        accuracy: accuracy.get(did) ?? { correct: 0, total: 0 },
        censures: censures.filter((d) => d === did).length,
        votingPower: votingPower(did, govCtx, "admission"),
        domainPowers: Object.fromEntries(
          (Object.keys(DOMAIN_WEIGHT_PROFILES) as (keyof typeof DOMAIN_WEIGHT_PROFILES)[]).map((k) => [k, votingPower(did, govCtx, k).power])
        ),
        delegatedTo: govDelegations.find((d) => d.from === did)?.to ?? null,
      };
    });
  }

  // 账本
  if (p === "/api/ledger" && req.method === "GET") return registry.chain;
  if (p === "/api/ledger/verify" && req.method === "GET") return registry.verifyChain();

  // ---------- 多节点网络 ----------
  if (p === "/api/net/info" && req.method === "GET") {
    return {
      node: nodeIdentity ? { did: nodeIdentity.did, name: nodeIdentity.name, endpoint: ADVERTISE } : OBSERVER ? { role: "observer", name: process.env.NODE_NAME ?? "observer" } : null,
      peers: PEERS,
      height: registry.chain.length,
      nodes: registry.nodeList(),
      ledger: registry.verifyChain(),
    };
  }
  if (p === "/api/net/entry" && req.method === "POST") {
    if (!nodeIdentity && !OBSERVER) throw new Error("本节点未启用多节点模式");
    return registry.ingest(body.entry as LedgerEntry);
  }
  if (p === "/api/net/sync" && req.method === "POST") {
    if (!nodeIdentity && !OBSERVER) throw new Error("本节点未启用多节点模式");
    const have = new Set((body.have as string[]) ?? []);
    return { entries: registry.entriesAfter(have), height: registry.chain.length };
  }
  if (p === "/api/net/subentry" && req.method === "POST") {
    if (!nodeIdentity && !OBSERVER) throw new Error("本节点未启用多节点模式");
    const chain = (allChains() as Record<string, SubChain>)[String(body.chainId)];
    if (!chain) return { ok: false, reason: "未知子链" };
    return { ok: chain.addRemote(body.entry as SubEntry) };
  }
  if (p === "/api/net/subsync" && req.method === "POST") {
    if (!nodeIdentity && !OBSERVER) throw new Error("本节点未启用多节点模式");
    const chain = (allChains() as Record<string, SubChain>)[String(body.chainId)];
    if (!chain) return { blocks: [], entries: [] };
    // 已封块追赶：对方链尾之后的成品块（重启/掉线恢复用）
    const tip = Number(body.tip ?? 0);
    const blocks = chain.blocks.slice(tip, tip + 20);
    const have = new Set((body.have as string[]) ?? []);
    return { blocks, entries: chain.open.filter((e) => !have.has(e.id)).slice(0, 500) };
  }
  // 验证者远程签块：重算候选块全部字段，通过才用本节点私钥签块哈希
  if (p === "/api/net/seal-approve" && req.method === "POST") {
    if (!nodeIdentity) throw new Error("本节点未启用多节点模式");
    const chain = (allChains() as Record<string, SubChain>)[String(body.chainId)];
    if (!chain) return { ok: false, reason: "未知子链" };
    const block = body.block as SubBlock;
    const bad = chain.validateCandidate(block);
    if (bad) return { ok: false, reason: bad };
    // 轮值提议者强制：分叉根因是各节点 nodeList 顺序不一致导致多头封块。
    // 指定提议者（按 DID 排序）之外的提案，仅当指定者联系不上（掉线补位）才签。
    const nodes = registry.nodeList();
    const designated = nodes.length ? nodes[block.height % nodes.length].did : null;
    const proposer = body.proposer ? String(body.proposer) : null;
    if (proposer && designated && proposer !== designated) {
      const d = nodes.find((n) => n.did === designated)!;
      let designatedAlive = true;
      try { await postJson(d.endpoint + "/api/net/info", {}, 1500); } catch { designatedAlive = false; }
      if (designatedAlive) return { ok: false, reason: `高度 ${block.height} 的轮值提议者是 ${d.name ?? designated.slice(0, 16)}，补位提案被拒` };
    }
    const sig = { by: nodeIdentity.did, signatureValue: signBytes(block.blockHash, nodeIdentity.privateKey) };
    // 单向可达网络中继：把签核请求转发给本节点够得着、且尚未见过的节点，签名随响应回传
    const via = (Array.isArray(body.via) ? body.via.map(String) : []) as string[];
    const relaySeals: { by: string; signatureValue: string }[] = [];
    for (const n of nodes) {
      if (n.did === nodeIdentity.did || n.did === proposer || via.includes(n.did)) continue;
      try {
        const rr = await postJson(n.endpoint + "/api/net/seal-approve", { chainId: String(body.chainId), proposer: proposer ?? nodeIdentity.did, block, via: [...via, nodeIdentity.did] }, 8000);
        if (rr && rr.ok && rr.signatureValue && rr.by) relaySeals.push({ by: rr.by, signatureValue: rr.signatureValue });
        for (const x of (rr?.relaySeals ?? []) as typeof relaySeals)
          if (!relaySeals.some((s) => s.by === x.by)) relaySeals.push(x);
      } catch { /* 对端不可达 */ }
    }
    return { ok: true, ...sig, relaySeals };
  }
  // 成品块广播：验多签法定人数才接受；接受后转发其余节点
  if (p === "/api/net/block" && req.method === "POST") {
    if (!nodeIdentity) throw new Error("本节点未启用多节点模式");
    const chain = (allChains() as Record<string, SubChain>)[String(body.chainId)];
    if (!chain) return { ok: false, reason: "未知子链" };
    const r = chain.acceptRemoteBlock(body.block as SubBlock, nodeKeys());
    if (r.ok) {
      const seen = new Set<string>([nodeIdentity.did, ...(Array.isArray(body.via) ? body.via.map(String) : [])]);
      for (const n of registry.nodeList())
        if (!seen.has(n.did)) fireAndForget(n.endpoint + "/api/net/block", { chainId: chain.id, block: body.block, via: [...seen, nodeIdentity.did] });
    }
    return r;
  }

  throw new Error(`未知路由 ${req.method} ${p}`);
}

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

// 安全事件日志：一切失败请求（验签失败/未知路由/非法参数）落盘，供 sec-defend 工人分析攻击行为
function logSecurity(rec: Record<string, unknown>): void {
  try {
    appendFileSync(join(DATA, "security.log"), JSON.stringify({ at: new Date().toISOString(), ...rec }) + "\n");
  } catch { /* 日志失败不影响主流程 */ }
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url!, `http://localhost:${PORT}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      }
      const result = await handleApi(req, url, body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(json(result));
    } else {
      const file = join(process.cwd(), "public", url.pathname === "/" ? "index.html" : url.pathname);
      if (existsSync(file)) {
        res.writeHead(200, { "content-type": MIME[extname(file)] ?? "text/plain" });
        res.end(readFileSync(file));
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    }
  } catch (e) {
    const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
    logSecurity({ ip, method: req.method, path: url.pathname, error: (e as Error).message.slice(0, 200) });
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
});

server.listen(PORT, () =>
  console.log(
    nodeIdentity
      ? `多节点验证节点「${nodeIdentity.name}」(${nodeIdentity.did.slice(0, 20)}…) 运行于 http://localhost:${PORT}，peers=${PEERS.join(",")}`
      : OBSERVER
        ? `只读观察节点运行于 http://localhost:${PORT}，同步源=${PEERS.join(",")}`
        : `Agent DID 原型运行于 http://localhost:${PORT}`
  )
);
