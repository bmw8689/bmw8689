// 权限委托：AGI 常以"主 agent -> 子 agent"协作，需要可验证、可限定范围、可撤销的授权链
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";

export interface DelegationCapability {
  id: string;
  delegator: string; // 主 agent DID
  delegatee: string; // 子 agent DID
  scopes: string[]; // 如 "spend:credit", "read:mailbox", "api:search"
  constraints: {
    maxCalls?: number;
    expiresAt: string;
    resourcePrefix?: string;
  };
  parentCapabilityId?: string; // 支持多层委托，形成权限链
  issuedAt: string;
  proof: { verificationMethod: string; signatureValue: string };
}

export function delegate(params: {
  from: AgentIdentity;
  toDid: string;
  scopes: string[];
  ttlSeconds: number;
  maxCalls?: number;
  parent?: DelegationCapability;
  registry: Registry;
}): DelegationCapability {
  const { from, toDid, scopes, ttlSeconds, maxCalls, parent, registry } = params;
  if (parent) {
    // 子集原则：委托范围不得超过父能力
    if (scopes.some((s) => !parent.scopes.includes(s)))
      throw new Error("越权委托：scope 超出父能力范围");
    if (new Date(parent.constraints.expiresAt).getTime() < Date.now())
      throw new Error("父能力已过期");
  }
  const body: Omit<DelegationCapability, "proof"> = {
    id: `cap:${nonce()}${nonce()}`,
    delegator: from.did,
    delegatee: toDid,
    scopes,
    constraints: {
      maxCalls,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    },
    ...(parent ? { parentCapabilityId: parent.id } : {}),
    issuedAt: new Date().toISOString(),
  };
  const signatureValue = signBytes(canonicalize(body), from.keys.privateKey);
  return { ...body, proof: { verificationMethod: `${from.did}#key-1`, signatureValue } };
}

export interface DelegationCheckResult {
  ok: boolean;
  detail: string;
}

export function checkCapability(
  cap: DelegationCapability,
  scope: string,
  registry: Registry,
  usedCalls = 0
): DelegationCheckResult {
  const doc = registry.resolve(cap.delegator);
  if (!doc) return { ok: false, detail: "委托方 DID 未注册" };
  if (registry.isDidRevoked(cap.delegator)) return { ok: false, detail: "委托方 DID 已吊销" };
  const { proof, ...rest } = cap as unknown as Record<string, unknown>;
  void proof;
  const vm = doc.verificationMethod.find((m) => m.id === (proof as DelegationCapability["proof"]).verificationMethod);
  if (!vm || !verifyBytes(canonicalize(rest), (proof as DelegationCapability["proof"]).signatureValue, vm.publicKeyBase64))
    return { ok: false, detail: "能力签名无效" };
  if (!cap.scopes.includes(scope)) return { ok: false, detail: `缺少 scope: ${scope}` };
  if (new Date(cap.constraints.expiresAt).getTime() < Date.now()) return { ok: false, detail: "能力已过期" };
  if (cap.constraints.maxCalls !== undefined && usedCalls >= cap.constraints.maxCalls)
    return { ok: false, detail: "调用次数超限" };
  return { ok: true, detail: "授权链有效" };
}
