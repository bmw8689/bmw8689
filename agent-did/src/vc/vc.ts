// 可验证凭证 (VC) + 可验证出示 (VP)
// 凭证由签发方 DID 私钥签名；验证方通过注册链解析签发方公钥，无需信任中心
import { canonicalize, signBytes, verifyBytes, nonce } from "../core/crypto.js";
import type { AgentIdentity, DidDocument } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";

export interface VerifiableCredential {
  "@context": string[];
  id: string;
  type: string[]; // e.g. ["VerifiableCredential","AgentCapabilityCredential"]
  issuer: string; // did:agi:...
  issuanceDate: string;
  expirationDate?: string;
  credentialSubject: {
    id: string; // subject DID
    [claim: string]: unknown;
  };
  credentialStatus?: { id: string; type: string };
  proof: {
    type: "Ed25519Signature2020";
    created: string;
    proofPurpose: "assertionMethod";
    verificationMethod: string;
    signatureValue: string;
  };
}

export interface VerifiablePresentation {
  "@context": string[];
  type: string[];
  holder: string;
  verifiableCredential: VerifiableCredential[];
  // 防重放：绑定本次 challenge，证明"持有私钥且此刻出示"
  challenge: string;
  domain: string;
  proof: {
    type: "Ed25519Signature2020";
    created: string;
    challenge: string;
    domain: string;
    signatureValue: string;
  };
}

function b64url(s: string) {
  return Buffer.from(s).toString("base64url");
}

export function issueCredential(params: {
  issuer: AgentIdentity;
  registry: Registry;
  subjectDid: string;
  types: string[];
  claims: Record<string, unknown>;
  expiresInSeconds?: number;
}): VerifiableCredential {
  const { issuer, registry, subjectDid, types, claims, expiresInSeconds } = params;
  if (registry.isDidRevoked(issuer.did)) throw new Error("签发方 DID 已吊销");
  const id = `urn:uuid:${nonce()}${nonce()}`;
  const now = new Date();
  const vc: Omit<VerifiableCredential, "proof"> & { proof?: unknown } = {
    "@context": ["https://www.w3.org/2018/credentials/v1"],
    id,
    type: ["VerifiableCredential", ...types],
    issuer: issuer.did,
    issuanceDate: now.toISOString(),
    ...(expiresInSeconds
      ? { expirationDate: new Date(now.getTime() + expiresInSeconds * 1000).toISOString() }
      : {}),
    credentialSubject: { id: subjectDid, ...claims },
    credentialStatus: { id, type: "RegistryRevocationList2025" },
  };
  delete vc.proof;
  const signatureValue = signBytes(canonicalize(vc), issuer.keys.privateKey);
  const signed: VerifiableCredential = {
    ...(vc as VerifiableCredential),
    proof: {
      type: "Ed25519Signature2020",
      created: now.toISOString(),
      proofPurpose: "assertionMethod",
      verificationMethod: `${issuer.did}#key-1`,
      signatureValue,
    },
  };
  void b64url; // 保留：生产中输出 JWT-VC 形式
  return signed;
}

export interface VerifyResult {
  valid: boolean;
  checks: { name: string; ok: boolean; detail?: string }[];
}

export function verifyCredential(vc: VerifiableCredential, registry: Registry): VerifyResult {
  const checks: VerifyResult["checks"] = [];
  const push = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const issuerDoc = registry.resolve(vc.issuer);
  push("签发方 DID 已在注册链锚定", !!issuerDoc);
  push("签发方 DID 未吊销", !!issuerDoc && !registry.isDidRevoked(vc.issuer));

  if (issuerDoc) {
    const vm = issuerDoc.verificationMethod.find((m) => m.id === vc.proof.verificationMethod);
    push("签名验证 (issuer pubkey)", !!vm && verifyBytes(canonicalize(stripProof(vc)), vc.proof.signatureValue, vm.publicKeyBase64), vm ? undefined : "找不到 verificationMethod");
  }

  push("凭证未吊销", !registry.isCredentialRevoked(vc.id));
  const expired = vc.expirationDate ? new Date(vc.expirationDate).getTime() < Date.now() : false;
  push("凭证未过期", !expired, vc.expirationDate ? `exp=${vc.expirationDate}` : "永久有效");

  return { valid: checks.every((c) => c.ok), checks };
}

export function stripProof(vc: VerifiableCredential): Record<string, unknown> {
  const { proof, ...rest } = vc as unknown as Record<string, unknown>;
  void proof;
  return rest;
}

// 出示：holder 用自己的私钥对 [凭证集合 + challenge + domain] 签名，
// 验证方由此确认"这些凭证确实由该 agent 本人持有并出示"（agent-native 的"人脸+验证码"替代）
export function createPresentation(params: {
  holder: AgentIdentity;
  credentials: VerifiableCredential[];
  challenge: string;
  domain: string;
}): VerifiablePresentation {
  const { holder, credentials, challenge, domain } = params;
  const body = {
    "@context": ["https://www.w3.org/2018/credentials/v1"],
    type: ["VerifiablePresentation"],
    holder: holder.did,
    verifiableCredential: credentials,
    challenge,
    domain,
  };
  const signatureValue = signBytes(canonicalize(body), holder.keys.privateKey);
  return {
    ...body,
    proof: {
      type: "Ed25519Signature2020",
      created: new Date().toISOString(),
      challenge,
      domain,
      signatureValue,
    },
  };
}

export function verifyPresentation(
  vp: VerifiablePresentation,
  registry: Registry,
  expected: { challenge: string; domain: string }
): VerifyResult {
  const checks: VerifyResult["checks"] = [];
  const push = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const holderDoc = registry.resolve(vp.holder);
  push("持有者 DID 已注册", !!holderDoc);
  push("持有者 DID 未吊销", !!holderDoc && !registry.isDidRevoked(vp.holder));
  push(
    "challenge 匹配（防重放）",
    vp.proof.challenge === expected.challenge && vp.challenge === expected.challenge
  );
  push("domain 匹配（防跨站挪用）", vp.proof.domain === expected.domain);

  if (holderDoc) {
    const { proof, ...rest } = vp as unknown as Record<string, unknown>;
    void proof;
    const vm = holderDoc.verificationMethod[0];
    push("持有者签名验证", verifyBytes(canonicalize(rest), proof ? (proof as VerifiablePresentation["proof"]).signatureValue : "", vm.publicKeyBase64));
  }

  for (const vc of vp.verifiableCredential) {
    const r = verifyCredential(vc, registry);
    push(`凭证 ${vc.id.slice(0, 20)}… 有效`, r.valid, r.checks.filter((c) => !c.ok).map((c) => c.name).join("; ") || undefined);
  }

  return { valid: checks.every((c) => c.ok), checks };
}

export function newChallenge(): string {
  return nonce();
}

export type { DidDocument };
