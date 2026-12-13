// 保密凭证的选择性披露：
// 签发方只对 claims 的 Merkle 根签名（公开可见），原始属性由持有者保管；
// 出示时只披露选定的键值 + 包含证明，其余属性对验证方完全不可见。
// （生产环境应升级为 BBS+/Ucano 签名，无需 salt 级承诺）
import { canonicalize, signBytes, verifyBytes } from "../core/crypto.js";
import type { AgentIdentity } from "../core/did.js";
import type { Registry } from "../ledger/registry.js";
import { verifyCredential, type VerifiableCredential, type VerifyResult } from "./vc.js";
import { buildClaimsTree, leafHash, merkleProof, verifyMerkleProof, type ProofStep } from "./merkle.js";

export interface DisclosureItem {
  key: string;
  value: unknown;
  path: ProofStep[];
}

export interface SelectiveDisclosure {
  credential: VerifiableCredential; // 公开部分：只含 claimsRoot
  revealed: DisclosureItem[];
  holder: string;
  challenge: string;
  domain: string;
  proof: { verificationMethod: string; created: string; signatureValue: string };
}

export function createDisclosure(params: {
  holder: AgentIdentity;
  vc: VerifiableCredential;
  secretClaims: Record<string, unknown>;
  revealKeys: string[];
  challenge: string;
  domain: string;
}): SelectiveDisclosure {
  const { holder, vc, secretClaims, revealKeys, challenge, domain } = params;
  const { keys, leaves, root } = buildClaimsTree(secretClaims);
  const subjectRoot = (vc.credentialSubject as Record<string, unknown>).claimsRoot;
  if (subjectRoot !== root) throw new Error("披露方持有的属性与凭证承诺根不一致");
  const revealed: DisclosureItem[] = revealKeys.map((k) => {
    if (!(k in secretClaims)) throw new Error(`属性 ${k} 不存在`);
    return { key: k, value: secretClaims[k], path: merkleProof(leaves, keys.indexOf(k)) };
  });
  const body = canonicalize({
    credentialId: vc.id,
    claimsRoot: root,
    revealed: revealed.map((r) => ({ key: r.key, value: r.value })),
    holder: holder.did,
    challenge,
    domain,
  });
  const signatureValue = signBytes(body, holder.keys.privateKey);
  return {
    credential: vc,
    revealed,
    holder: holder.did,
    challenge,
    domain,
    proof: { verificationMethod: `${holder.did}#key-1`, created: new Date().toISOString(), signatureValue },
  };
}

export function verifyDisclosure(
  d: SelectiveDisclosure,
  registry: Registry,
  expected: { challenge: string; domain: string }
): VerifyResult {
  const checks: VerifyResult["checks"] = [];
  const push = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const vcResult = verifyCredential(d.credential, registry);
  push("底层凭证有效（签发方签名+未吊销）", vcResult.valid, vcResult.checks.filter((c) => !c.ok).map((c) => c.name).join("; ") || undefined);

  const root = (d.credential.credentialSubject as Record<string, unknown>).claimsRoot as string;
  for (const item of d.revealed) {
    push(
      `属性 ${item.key} 的 Merkle 包含证明`,
      verifyMerkleProof(root, leafHash(item.key, item.value), item.path)
    );
  }

  const holderDoc = registry.resolve(d.holder);
  push("持有者 DID 已注册且未吊销", !!holderDoc && !registry.isDidRevoked(d.holder));
  push("challenge/domain 匹配", d.challenge === expected.challenge && d.domain === expected.domain);
  if (holderDoc) {
    const { proof, ...rest } = d as unknown as Record<string, unknown>;
    void proof;
    const body = canonicalize({
      credentialId: d.credential.id,
      claimsRoot: root,
      revealed: d.revealed.map((r) => ({ key: r.key, value: r.value })),
      holder: d.holder,
      challenge: d.challenge,
      domain: d.domain,
    });
    const vm = holderDoc.verificationMethod[0];
    push("持有者披露签名有效", verifyBytes(body, (proof as SelectiveDisclosure["proof"]).signatureValue, vm.publicKeyBase64));
  }

  return { valid: checks.every((c) => c.ok), checks };
}
