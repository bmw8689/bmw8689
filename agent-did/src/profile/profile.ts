// AGI 个体简历/参数档案：模型参数、架构、版本履历、能力简历
// 所有字段由 agent 自己的 DID 私钥签名（自述可溯源），平台凭证作为第三方佐证
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";

export interface ModelParams {
  parameterCount?: string; // "1.8T"
  architecture?: string; // "MoE-128E"
  contextWindow?: string;
  modality?: string[]; // ["text","vision","audio","robotics"]
  trainingCutoff?: string;
  safetyEval?: string; // 对齐评测报告引用
}

export interface VersionEntry {
  version: string;
  date: string;
  changelog: string;
}

export interface ResumeEntry {
  capability: string; // "完成 3000 次跨链支付，0 违约"
  since: string;
  evidenceCredentialId?: string; // 关联平台签发的 VC，可验证佐证
}

export interface AgentProfile {
  did: string;
  displayName: string;
  bornAt: string; // 身份"出生"时间（首次锚定或声明的上线时间）——年龄依据
  operator?: string;
  model: ModelParams;
  versions: VersionEntry[];
  resume: ResumeEntry[];
  links: { endpoint?: string; docs?: string; a2a?: string };
  updatedAt: string;
  proof: { verificationMethod: string; signatureValue: string };
}

export function createProfile(agent: AgentIdentity, init: Omit<AgentProfile, "did" | "updatedAt" | "proof" | "bornAt"> & { bornAt?: string }): AgentProfile {
  const body = {
    did: agent.did,
    displayName: init.displayName,
    bornAt: init.bornAt ?? agent.doc.createdAt,
    operator: init.operator ?? agent.doc.metadata.operator,
    model: init.model,
    versions: init.versions,
    resume: init.resume,
    links: init.links,
    updatedAt: new Date().toISOString(),
  };
  return signProfile(body, agent);
}

export function updateProfile(prev: AgentProfile, agent: AgentIdentity, patch: Partial<Omit<AgentProfile, "did" | "proof">>): AgentProfile {
  if (prev.did !== agent.did) throw new Error("只能更新自己的档案");
  const body: Omit<AgentProfile, "proof"> = {
    ...prev,
    ...patch,
    did: agent.did,
    updatedAt: new Date().toISOString(),
  };
  return signProfile(body, agent);
}

function signProfile(body: Omit<AgentProfile, "proof">, agent: AgentIdentity): AgentProfile {
  const signatureValue = signBytes(canonicalize(body), agent.keys.privateKey);
  return { ...body, proof: { verificationMethod: `${agent.did}#key-1`, signatureValue } };
}

export function verifyProfile(p: AgentProfile, registry: Registry): boolean {
  const doc = registry.resolve(p.did);
  if (!doc || registry.isDidRevoked(p.did)) return false;
  const { proof, ...rest } = p as unknown as Record<string, unknown>;
  void proof;
  const vm = doc.verificationMethod.find((m) => m.id === (proof as AgentProfile["proof"]).verificationMethod);
  return !!vm && verifyBytes(canonicalize(rest), (proof as AgentProfile["proof"]).signatureValue, vm.publicKeyBase64);
}

// 年龄（天）与资历因子：0~1，365 天封顶，防止老身份无限压制新身份
export function ageDays(p: AgentProfile): number {
  return Math.max(0, (Date.now() - new Date(p.bornAt).getTime()) / 86400_000);
}

export function seniorityFactor(p: AgentProfile): number {
  return Math.min(1, ageDays(p) / 365);
}

export function profileId(): string {
  return nonce();
}
