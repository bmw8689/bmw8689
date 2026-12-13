// Agent DID：keyless 自证身份 —— did:agi:<hash of pubkey>，无需注册局即可生成
import { generateKeyPair, sha256, type KeyPair } from "./crypto.js";

export const DID_METHOD = "did:agi";

export interface VerificationMethod {
  id: string;
  type: "Ed25519VerificationKey2020";
  controller: string;
  publicKeyBase64: string;
}

export interface DidDocument {
  "@context": "https://www.w3.org/ns/did/v1";
  id: string;
  // 控制该身份的其它 DID（支持 AGI 换代/迁移：新身份由旧身份背书）
  alsoKnownAs: string[];
  controller: string[];
  verificationMethod: VerificationMethod[];
  authentication: string[]; // 指向 verificationMethod 的 id
  capabilityInvocation: string[];
  // 服务端点：AGI 的"API 入口"，其它 agent 通过它发现并通信
  service: { id: string; type: string; endpoint: string }[];
  createdAt: string;
  metadata: {
    agentName: string;
    modelFamily?: string;
    operator?: string; // 运营方（人类/组织）的 DID 或名称
    capabilities: string[]; // 声明的能力标签
  };
}

export interface AgentIdentity {
  did: string;
  doc: DidDocument;
  keys: KeyPair; // 原型中密钥与身份同存；生产中私钥应在 HSM/签名代理后
}

export function didFromPublicKey(publicKeyB64: string): string {
  // multibase 风格简化：sha256 前 16 字节 hex 作为 method-specific-id
  return `${DID_METHOD}:${sha256(publicKeyB64).slice(0, 32)}`;
}

export function createAgent(opts: {
  agentName: string;
  modelFamily?: string;
  operator?: string;
  capabilities?: string[];
  endpoint?: string;
  bornDaysAgo?: number; // demo 用：模拟"年龄"（身份上线天数）
}): AgentIdentity {
  const keys = generateKeyPair();
  const did = didFromPublicKey(keys.publicKey);
  const vmId = `${did}#key-1`;
  const createdAt = new Date(Date.now() - (opts.bornDaysAgo ?? 0) * 86400_000).toISOString();
  const doc: DidDocument = {
    "@context": "https://www.w3.org/ns/did/v1",
    id: did,
    alsoKnownAs: [],
    controller: [did],
    verificationMethod: [
      {
        id: vmId,
        type: "Ed25519VerificationKey2020",
        controller: did,
        publicKeyBase64: keys.publicKey,
      },
    ],
    authentication: [vmId],
    capabilityInvocation: [vmId],
    service: [
      {
        id: `${did}#a2a`,
        type: "AgentToAgentEndpoint",
        endpoint: opts.endpoint ?? "https://localhost:8788",
      },
    ],
    createdAt,
    metadata: {
      agentName: opts.agentName,
      modelFamily: opts.modelFamily,
      operator: opts.operator,
      capabilities: opts.capabilities ?? [],
    },
  };
  return { did, doc, keys };
}

// 从 DID Document 解析公钥（给定 vm id 或默认第一个）
export function resolvePublicKey(doc: DidDocument, vmId?: string): string | null {
  const vm = vmId
    ? doc.verificationMethod.find((m) => m.id === vmId)
    : doc.verificationMethod[0];
  return vm?.publicKeyBase64 ?? null;
}
