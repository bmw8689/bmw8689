// 端到端验证：完整走一遍身份→签发→出示→认证→委托→声誉→吊销 的信任闭环
const BASE = "http://localhost:8788";
const api = async (path, body) => {
  const r = await fetch(BASE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json();
  if (j.error) throw new Error(path + " -> " + j.error);
  return j;
};
let pass = 0, fail = 0;
const t = (name, cond, extra = "") => { cond ? (pass++, console.log("  ✔", name)) : (fail++, console.log("  ✘", name, extra)); };

const agents = await api("/api/agents");
const platform = agents.find((a) => a.agentName === "ToolHub 平台");

console.log("\n[1] 身份注册与解析");
const alice = await api("/api/agents", { agentName: "Alice-Agent", modelFamily: "AGI-x", capabilities: ["code-gen", "payment"] });
const bob = await api("/api/agents", { agentName: "Bob-Agent", capabilities: ["web-search"] });
t("did:agi 由公钥派生", alice.did.startsWith("did:agi:") && alice.did !== bob.did);
const resolved = await api(`/api/agents/${encodeURIComponent(alice.did)}`);
t("注册链可解析 DID Document", resolved.doc.id === alice.did && !!resolved.doc.verificationMethod[0].publicKeyBase64);

console.log("\n[2] 可验证凭证签发/验证");
const vc = await api("/api/credentials/issue", {
  issuerDid: platform.did, subjectDid: alice.did,
  types: ["KYACredential"], claims: { level: "verified", tier: "gold" }, expiresInSeconds: 3600,
});
let vr = await api("/api/credentials/verify", { vc });
t("凭证验签通过（仅靠链上公钥，无中心信任）", vr.valid, JSON.stringify(vr.checks.filter(c => !c.ok)));

console.log("\n[3] 可验证出示 VP + 防重放");
const ch = await api("/api/presentations/challenge", { domain: "partner.example.com" });
const vp = await api("/api/presentations/create", { holderDid: alice.did, credentialIds: [vc.id], challenge: ch.challenge, domain: ch.domain });
let pr = await api("/api/presentations/verify", { vp, challenge: ch.challenge, domain: ch.domain });
t("VP 验证通过（本人持有 + 凭证有效）", pr.valid, JSON.stringify(pr.checks.filter(c => !c.ok)));
const ch2 = await api("/api/presentations/challenge", { domain: "partner.example.com" });
pr = await api("/api/presentations/verify", { vp, challenge: ch2.challenge, domain: ch2.domain });
t("重放旧 VP 被拒绝", !pr.valid);

console.log("\n[4] Agent-native 登录（challenge-response）");
const sess = await api("/api/auth/begin", { did: alice.did });
const { signature } = await api("/api/auth/sign", { did: alice.did, challenge: sess.challenge });
let ar = await api("/api/auth/respond", { sessionId: sess.sessionId, signature });
t("私钥持有证明通过", ar.ok, ar.detail);
ar = await api("/api/auth/respond", { sessionId: sess.sessionId, signature: "AAAA" + signature.slice(4) });
t("伪造签名被拒绝", !ar.ok, ar.detail);

console.log("\n[5] 权限委托");
const cap = await api("/api/delegations", { fromDid: alice.did, toDid: bob.did, scopes: ["api:search", "read:mailbox"], ttlSeconds: 3600, maxCalls: 5 });
let dr = await api("/api/delegations/check", { capability: cap, scope: "api:search", usedCalls: 2 });
t("子 agent 凭能力凭证调用被放行", dr.ok, dr.detail);
dr = await api("/api/delegations/check", { capability: cap, scope: "spend:credit", usedCalls: 2 });
t("越权 scope 被拒绝", !dr.ok, dr.detail);
dr = await api("/api/delegations/check", { capability: cap, scope: "api:search", usedCalls: 5 });
t("超出调用配额被拒绝", !dr.ok, dr.detail);

console.log("\n[6] 跨平台声誉");
for (const [platformName, score] of [["ToolHub", 4.8], ["MarketX", 4.2], ["DevArena", 4.6]]) {
  await api("/api/reputation/attest", { attesterDid: platform.did, subjectDid: alice.did, platform: platformName, dimension: "reliability", score });
}
// 女巫攻击：新注册 agent 给 bob 集中刷高分
const sybils = [];
for (let i = 0; i < 4; i++) sybils.push(await api("/api/agents", { agentName: "Sybil-" + i }));
for (const s of sybils) await api("/api/reputation/attest", { attesterDid: s.did, subjectDid: bob.did, platform: "FarmaBot", dimension: "quality", score: 5 });
const ra = await api(`/api/reputation/${encodeURIComponent(alice.did)}`);
const rb = await api(`/api/reputation/${encodeURIComponent(bob.did)}`);
t("多平台交叉声誉聚合", ra.report.attestationCount === 3 && ra.report.platformCount === 3 && ra.report.overall > 4);
t("新号集中刷分 → 女巫风险标记", rb.report.sybilRisk !== "low", JSON.stringify(rb.report));
t("刷分被加权惩罚（bob 分数低于原始均值 5.0）", rb.report.overall < 5.0, `got ${rb.report.overall}`);

console.log("\n[7] 吊销传播");
await api("/api/credentials/revoke", { credentialId: vc.id, by: platform.did, reason: "发现违规" });
vr = await api("/api/credentials/verify", { vc });
t("凭证吊销后验证失败", !vr.valid);
await api(`/api/agents/${encodeURIComponent(bob.did)}/revoke`, { by: bob.did, reason: "退出网络" });
const sess2 = await api("/api/auth/begin", { did: bob.did });
const { signature: sig2 } = await api("/api/auth/sign", { did: bob.did, challenge: sess2.challenge });
ar = await api("/api/auth/respond", { sessionId: sess2.sessionId, signature: sig2 });
t("DID 吊销后登录被拒绝", !ar.ok, ar.detail);

console.log("\n[8] 账本完整性");
const lv = await api("/api/ledger/verify");
t("哈希链无断裂", lv.ok);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
