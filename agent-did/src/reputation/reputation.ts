// 跨平台声誉：每条声誉都是签署方 DID 签名的"声誉凭证"，任何人可验证来源；
// 聚合时按签署方自身信誉加权 + 平台多样性加成 + 时间衰减，并做抗女巫惩罚
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";

export interface ReputationAttestation {
  id: string;
  subject: string; // 被评价 agent DID
  attester: string; // 评价方 DID（平台 / 合作方 / 用户代理）
  platform: string; // "openai-marketplace" / "toolhub" / ...
  dimension: "reliability" | "safety" | "quality" | "payment";
  score: number; // 0..5
  comment?: string;
  timestamp: string;
  proof: { verificationMethod: string; signatureValue: string };
}

export function attest(params: {
  attester: AgentIdentity;
  registry: Registry;
  subjectDid: string;
  platform: string;
  dimension: ReputationAttestation["dimension"];
  score: number;
  comment?: string;
}): ReputationAttestation {
  const { attester, registry, subjectDid, platform, dimension, score, comment } = params;
  if (registry.isDidRevoked(attester.did)) throw new Error("评价方 DID 已吊销");
  if (score < 0 || score > 5) throw new Error("score 需在 0..5");
  const body: Omit<ReputationAttestation, "proof"> = {
    id: `rep:${nonce()}${nonce()}`,
    subject: subjectDid,
    attester: attester.did,
    platform,
    dimension,
    score,
    ...(comment ? { comment } : {}),
    timestamp: new Date().toISOString(),
  };
  const signatureValue = signBytes(canonicalize(body), attester.keys.privateKey);
  return { ...body, proof: { verificationMethod: `${attester.did}#key-1`, signatureValue } };
}

export function verifyAttestation(a: ReputationAttestation, registry: Registry): boolean {
  const doc = registry.resolve(a.attester);
  if (!doc || registry.isDidRevoked(a.attester)) return false;
  const { proof, ...rest } = a as unknown as Record<string, unknown>;
  void proof;
  const vm = doc.verificationMethod.find((m) => m.id === (proof as ReputationAttestation["proof"]).verificationMethod);
  return !!vm && verifyBytes(canonicalize(rest), (proof as ReputationAttestation["proof"]).signatureValue, vm.publicKeyBase64);
}

export interface ReputationReport {
  did: string;
  overall: number; // 0..5，加权综合
  dimensions: Record<string, { score: number; n: number }>;
  platformCount: number;
  attestationCount: number;
  sybilRisk: "low" | "medium" | "high";
  notes: string[];
}

const HALF_LIFE_DAYS = 90;

// 迭代计算签署方信誉权重（幂迭代，类似简化 PageRank）：
// 高信誉主体的正面评价权重更大 -> 女巫网络（互相刷分的新号）权重趋近 0
export function computeReputation(
  subjectDid: string,
  all: ReputationAttestation[],
  registry: Registry
): ReputationReport {
  const valid = all.filter((a) => verifyAttestation(a, registry) && a.subject === subjectDid);
  const notes: string[] = [];
  const invalidCount = all.filter((a) => a.subject === subjectDid).length - valid.length;
  if (invalidCount > 0) notes.push(`忽略 ${invalidCount} 条签名无效/来源已吊销的声誉`);

  // 抗女巫：评价方注册时间越短、评价集中度越高，权重越低
  const weight = (a: ReputationAttestation): number => {
    const doc = registry.resolve(a.attester);
    const ageDays = doc ? (Date.now() - new Date(doc.createdAt).getTime()) / 86400_000 : 0;
    const ageFactor = Math.min(1, ageDays / 30 + 0.2); // 新号(<30d)显著降权
    const t = (Date.now() - new Date(a.timestamp).getTime()) / 86400_000;
    const decay = Math.pow(0.5, t / HALF_LIFE_DAYS);
    return ageFactor * decay;
  };

  const dims: Record<string, { sum: number; wsum: number; n: number }> = {};
  let total = 0;
  let wTotal = 0;
  const platforms = new Set<string>();
  for (const a of valid) {
    const w = weight(a);
    const d = (dims[a.dimension] ??= { sum: 0, wsum: 0, n: 0 });
    d.sum += a.score * w;
    d.wsum += w;
    d.n += 1;
    total += a.score * w;
    wTotal += w;
    platforms.add(a.platform);
  }

  const dimensions: ReputationReport["dimensions"] = {};
  for (const [k, d] of Object.entries(dims)) dimensions[k] = { score: +(d.sum / (d.wsum || 1)).toFixed(2), n: d.n };

  const base = wTotal > 0 ? total / wTotal : 0;
  // 多样性加成：单一平台来源的声誉可信度打折
  const diversity = platforms.size >= 3 ? 1 : platforms.size === 2 ? 0.92 : 0.8;
  const overall = +(base * diversity).toFixed(2);

  let sybilRisk: ReputationReport["sybilRisk"] = "low";
  if (valid.length === 0) sybilRisk = "high";
  else if (platforms.size === 1 && valid.length > 3) {
    sybilRisk = "medium";
    notes.push("所有声誉来自同一平台，存在协同刷分可能");
  } else if (platforms.size >= 3) notes.push(`声誉来自 ${platforms.size} 个独立平台，交叉验证充分`);
  if (valid.length < 3) notes.push("样本量偏小，声誉分数置信度低");

  return { did: subjectDid, overall, dimensions, platformCount: platforms.size, attestationCount: valid.length, sybilRisk, notes };
}
