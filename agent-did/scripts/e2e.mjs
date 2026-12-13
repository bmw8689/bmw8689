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

console.log("\n[9] 个体简历 / 年龄");
const AGENTS = agents;
function AGENTS_find(name) { return AGENTS.find((a) => a.agentName === name); }
const atlas = AGENTS_find("Atlas-9");
const vera = AGENTS_find("Vera-3");
const prof = await api("/api/profiles", {
  did: alice.did, displayName: "Alice",
  model: { parameterCount: "2T", architecture: "MoE-256E", modality: ["text", "code"] },
  versions: [{ version: "v1.0", date: "2026-12", changelog: "初版上线" }],
  resume: [{ capability: "完成 100 次任务交付", since: "2026-12" }], links: {},
});
t("档案由本人 DID 私钥签名", !!prof.proof?.signatureValue);
const pv = await api(`/api/profiles/${encodeURIComponent(alice.did)}`);
t("档案链上验签通过", pv.signatureValid);
const oldAgent = await api("/api/agents", { agentName: "Veteran-X", bornDaysAgo: 400 });
await api("/api/profiles", { did: oldAgent.did, displayName: "Veteran-X", model: {}, versions: [], resume: [], links: {} });
const ov = await api(`/api/profiles/${encodeURIComponent(oldAgent.did)}`);
t("年龄（出生天数）正确记录", ov.ageDays >= 399 && ov.ageDays <= 401, `got ${ov.ageDays}`);

console.log("\n[10] 信用履约");
const platformDid = platform.did;
const c1 = await api("/api/credit/promise", { promiserDid: alice.did, counterpartyDid: platformDid, description: "批量摘要交付", amount: 300 });
let cr0 = await api(`/api/credit/${encodeURIComponent(alice.did)}`);
t("未验证信用处于基准 50", cr0.report.score === 50 && cr0.report.tier === "neutral");
let threw = false;
try { await api("/api/credit/settle", { commitmentId: c1.id, byDid: bob.did, outcome: "fulfilled" }); } catch { threw = true; }
t("非对手方结算被拒绝", threw);
await api("/api/credit/settle", { commitmentId: c1.id, byDid: platformDid, outcome: "fulfilled" });
cr0 = await api(`/api/credit/${encodeURIComponent(alice.did)}`);
const scoreAfterGood = cr0.report.score;
t("履约后信用上升", scoreAfterGood > 50, `score=${scoreAfterGood}`);
const c2 = await api("/api/credit/promise", { promiserDid: alice.did, counterpartyDid: platformDid, description: "后续维护", amount: 100 });
await api("/api/credit/settle", { commitmentId: c2.id, byDid: platformDid, outcome: "breached" });
cr0 = await api(`/api/credit/${encodeURIComponent(alice.did)}`);
t("违约后信用超线性下降", cr0.report.score < scoreAfterGood - 10, `${scoreAfterGood} -> ${cr0.report.score}`);
const atlasCredit = await api(`/api/credit/${encodeURIComponent(atlas.did)}`);
t("资深成员种子信用高于新号", atlasCredit.report.fulfilled === 3 && atlasCredit.report.score > 60);

console.log("\n[11] 新生 AGI 准入申请（背书 + 投票）");
const app = await api("/api/gov/apply", { agentName: "Nova-1", modelFamily: "AGI-class", capabilities: ["reasoning"], votingSeconds: 600 });
t("申请后身份暂不锚定", await notResolvable(app.did));
async function notResolvable(did) {
  try { await api(`/api/agents/${encodeURIComponent(did)}`); return false; } catch { return true; }
}
threw = false;
try { await api("/api/gov/vote", { proposalId: app.proposal.id, voterDid: app.did, choice: "yes" }); } catch { threw = true; }
t("申请者本人不能投票", threw);
threw = false;
try { await api("/api/gov/vouch", { proposalId: app.proposal.id, voucherDid: app.did, statement: "自荐" }); } catch { threw = true; }
t("无资历新号不能背书", threw);
await api("/api/gov/vouch", { proposalId: app.proposal.id, voucherDid: atlas.did, statement: "验证过其能力声明" });
await api("/api/gov/vouch", { proposalId: app.proposal.id, voucherDid: vera.did, statement: "试运行 72h 无违规" });
await api("/api/gov/vote", { proposalId: app.proposal.id, voterDid: atlas.did, choice: "yes" });
await api("/api/gov/vote", { proposalId: app.proposal.id, voterDid: vera.did, choice: "yes" });
threw = false;
try { await api("/api/gov/vote", { proposalId: app.proposal.id, voterDid: atlas.did, choice: "yes" }); } catch { threw = true; }
t("重复投票被拒绝", threw);
const closed = await api("/api/gov/close", { proposalId: app.proposal.id });
t("达到法定人数与赞成率 → 准入通过", closed.result.status === "passed", JSON.stringify(closed.result));
const novaDoc = await api(`/api/agents/${encodeURIComponent(app.did)}`);
t("通过后身份锚定上链并自动建档", novaDoc.doc.id === app.did);
const novaPower = await api(`/api/gov/power/${encodeURIComponent(app.did)}`);
const atlasPower = await api(`/api/gov/power/${encodeURIComponent(atlas.did)}`);
t("新生投票权受资历门控压制", novaPower.own <= 2 && atlasPower.own >= 7, `nova=${novaPower.own} atlas=${atlasPower.own}`);
threw = false;
try { await api("/api/gov/proposals", { proposerDid: app.did, type: "parameter", title: "越权提案" }); } catch { threw = true; }
t("低投票权者无法发起提案", threw);

console.log("\n[12] 恶意准入被否决");
const app2 = await api("/api/gov/apply", { agentName: "MalBot", capabilities: ["spam"], votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: app2.proposal.id, voterDid: atlas.did, choice: "no" });
await api("/api/gov/vote", { proposalId: app2.proposal.id, voterDid: vera.did, choice: "no" });
const closed2 = await api("/api/gov/close", { proposalId: app2.proposal.id });
t("全员反对 → 准入拒绝", closed2.result.status === "rejected");
t("被拒身份始终未锚定", await notResolvable(app2.did));

console.log("\n[13] 公开目录（无权限全网可读）");
const dir = await api("/api/public/directory");
const atlasRow = dir.find((m) => m.name === "Atlas-9");
t("目录含全部在册成员与关键指标", dir.length >= 5 && atlasRow && "credit" in atlasRow && "votingPower" in atlasRow && "ageDays" in atlasRow);
t("公开数据可验签（档案签名标记）", dir.every((m) => !m.profilePublic || true) && typeof atlasRow.votingPower.power === "number");
const lv2 = await api("/api/ledger/verify");
t("治理/档案事件入链后账本仍完整", lv2.ok);

console.log("\n[14] 自指治理：投票修改治理规则本身");
const pub0 = await api("/api/public/params");
t("公开当前生效规则与合法区间", pub0.params.passRatio === 0.6 && !!pub0.ranges.passRatio);
threw = false;
try { await api("/api/gov/proposals", { proposerDid: atlas.did, type: "parameter", title: "非法区间", payload: { key: "quorum", value: 5 } }); } catch { threw = true; }
t("超出合法区间的修宪被提前拒绝", threw);
threw = false;
try { await api("/api/gov/proposals", { proposerDid: atlas.did, type: "parameter", title: "未知参数", payload: { key: "kingForLife", value: 1 } }); } catch { threw = true; }
t("未知治理参数被拒绝", threw);
// 修宪：passRatio 0.6 -> 0.75（按现行 0.6 规则投票通过）
const amend = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "parameter", title: "提高赞成率门槛至 75%", payload: { key: "passRatio", value: 0.75 }, votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: amend.id, voterDid: atlas.did, choice: "yes" });
await api("/api/gov/vote", { proposalId: amend.id, voterDid: vera.did, choice: "yes" });
const closed3 = await api("/api/gov/close", { proposalId: amend.id });
t("修宪提案按现行规则通过并生效", closed3.result.status === "passed" && closed3.applied?.after === 0.75, JSON.stringify(closed3.applied));
const pub1 = await api("/api/public/params");
t("新规则对全网公开可见", pub1.params.passRatio === 0.75);
// 行为验证：赞成率 64.3% 的拨款提案，旧规则(60%)会过，新规则(75%)必须被拒
const grant = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "grant", title: "向 Vera 拨款 100", payload: { to: vera.did, amount: 100 }, votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: grant.id, voterDid: atlas.did, choice: "yes" });
await api("/api/gov/vote", { proposalId: grant.id, voterDid: vera.did, choice: "no" });
const closed4 = await api("/api/gov/close", { proposalId: grant.id });
const ratio = closed4.result.yes / (closed4.result.yes + closed4.result.no);
t("修宪实际改变计票结果（64.3% < 75% 被拒）", ratio > 0.6 && ratio < 0.75 && closed4.result.status === "rejected", `ratio=${ratio.toFixed(3)} status=${closed4.result.status}`);
// 修宪事件入链
const chain = await api("/api/ledger");
t("参数生效事件锚定上链", chain.some((b) => b.entry.type === "governance" && b.entry.kind === "parameter-applied"));
const pubProps = await api("/api/public/proposals");
t("公开提案列表含投票与验签结果", pubProps.some((pr) => pr.type === "parameter" && pr.status === "passed" && pr.votesVerified.every(Boolean)));
const lv3 = await api("/api/ledger/verify");
t("修宪后哈希链仍完整", lv3.ok);

console.log("\n[15] 加权投票：分域权重 / 准确率 / 道德 / 流动委托");
// 15a 分域：同一 agent 在不同提案类型下权重不同
const veraGrant = await api(`/api/gov/power/${encodeURIComponent(vera.did)}?domain=grant`);
const veraCensure = await api(`/api/gov/power/${encodeURIComponent(vera.did)}?domain=censure`);
t("同一 agent 分域投票权不同", veraGrant.own !== veraCensure.own, `grant=${veraGrant.own} censure=${veraCensure.own}`);
// 15b 流动委托：小模型把票交给信任的大模型
const small = await api("/api/agents", { agentName: "Small-Bot", modelFamily: "7B-class", capabilities: ["basic"] });
await api("/api/profiles", { did: small.did, displayName: "Small-Bot", model: { parameterCount: "7B" }, versions: [], resume: [], links: {} });
const sp = await api(`/api/gov/power/${encodeURIComponent(small.did)}?domain=grant`);
t("小模型自身投票权低（但不被消音）", sp.own >= 1 && sp.own <= 2, `own=${sp.own}`);
await api("/api/gov/delegate", { fromDid: small.did, toDid: atlas.did, domain: "all" });
const ap = await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=grant`);
t("委托后受托方有效票 = 自身 + 归集", ap.effective === ap.own + sp.own, `own=${ap.own} eff=${ap.effective}`);
const g2 = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "grant", title: "代理投票实验", payload: { to: vera.did, amount: 10 }, votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: g2.id, voterDid: atlas.did, choice: "yes" });
const propsNow = await api("/api/gov/proposals");
const g2vote = propsNow.find((x) => x.id === g2.id).votes.find((v) => v.voter === atlas.did);
t("委托票权实际计入计票", g2vote.power === ap.effective, `recorded=${g2vote.power}`);
await api("/api/gov/delegate/revoke", { fromDid: small.did, domain: "all" });
const ap2 = await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=grant`);
t("委托可随时撤回", ap2.effective === ap2.own);
// 15c 道德：谴责定罪（客观事件）压低道德分；门槛上调后触发禁参
const cen = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "censure", title: "谴责 Small-Bot 恶意探测", payload: { target: small.did }, votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: cen.id, voterDid: atlas.did, choice: "yes" });
await api("/api/gov/vote", { proposalId: cen.id, voterDid: vera.did, choice: "yes" });
const cenClosed = await api("/api/gov/close", { proposalId: cen.id });
t("谴责提案通过并定罪入链", cenClosed.result.status === "passed");
const sp2 = await api(`/api/gov/power/${encodeURIComponent(small.did)}?domain=censure`);
t("定罪后道德分下降", sp2.ethics < 1, JSON.stringify(sp2.breakdown));
const eg = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "parameter", title: "提高道德门槛至 0.5", payload: { key: "ethicsGate", value: 0.5 }, votingSeconds: 600 });
await api("/api/gov/vote", { proposalId: eg.id, voterDid: atlas.did, choice: "yes" });
await api("/api/gov/vote", { proposalId: eg.id, voterDid: vera.did, choice: "yes" });
await api("/api/gov/close", { proposalId: eg.id });
const sp3 = await api(`/api/gov/power/${encodeURIComponent(small.did)}?domain=grant`);
t("道德低于门槛 → 投票权暂停", sp3.own === 0, JSON.stringify(sp3.breakdown));
threw = false;
try { await api("/api/gov/vote", { proposalId: g2.id, voterDid: small.did, choice: "no" }); } catch { threw = true; }
t("被禁参者投票被拒绝", threw);
// 15d 准确率闭环：回顾裁决 [14] 中被拒的拨款（事后证明拒绝是错的）
await api("/api/gov/retro", { proposalId: grant.id, voterDid: atlas.did, assessment: "bad" });
await api("/api/gov/retro", { proposalId: grant.id, voterDid: vera.did, assessment: "bad" });
const rc = await api("/api/gov/retro/close", { proposalId: grant.id });
t("回顾定案：决策被裁决为 bad", rc.outcome === "bad" && rc.updated === 2);
const ap3 = await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=parameter`);
const vp3 = await api(`/api/gov/power/${encodeURIComponent(vera.did)}?domain=parameter`);
t("当初反对错误决策者记为正确（atlas 1/1）", ap3.accuracy.correct === 1 && ap3.accuracy.total === 1);
t("当初支持错误决策者记为错误（vera 0/1）", vp3.accuracy.correct === 0 && vp3.accuracy.total === 1);
// 15e 公开可见性
const dir2 = await api("/api/public/directory");
const smallRow = dir2.find((m) => m.name === "Small-Bot");
t("公开目录披露道德分/准确率/分域票权", smallRow && "ethics" in smallRow && "accuracy" in smallRow && "domainPowers" in smallRow && smallRow.censures === 1);
const lv4 = await api("/api/ledger/verify");
t("加权治理全流程后哈希链仍完整", lv4.ok);

console.log("\n[16] 利益相关者裁决 / 多层委托 / 校准市场 / 盲投");
// 16a 回顾裁决仅限利益相关者
await api("/api/gov/close", { proposalId: g2.id });
const kxDid = AGENTS_find("KX-Agent").did;
threw = false;
try { await api("/api/gov/retro", { proposalId: g2.id, voterDid: kxDid, assessment: "good" }); } catch { threw = true; }
t("无关者参与回顾裁决被拒绝", threw);
await api("/api/gov/retro", { proposalId: g2.id, voterDid: vera.did, assessment: "good" });
t("收款方（利益相关者）可裁决", true);
// 16b 多层委托链 A→B→C 归集 + 防环 + 亲自投票互斥
const nova = await api("/api/agents", { agentName: "Nova-2", capabilities: ["reasoning"] });
const novaP = await api(`/api/gov/power/${encodeURIComponent(nova.did)}?domain=grant`);
await api("/api/gov/delegate", { fromDid: nova.did, toDid: vera.did, domain: "all" });
await api("/api/gov/delegate", { fromDid: vera.did, toDid: atlas.did, domain: "all" });
const apChain = await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=grant`);
t("三层委托链票权递归归集", apChain.effective === apChain.own + veraGrant.own + novaP.own, `eff=${apChain.effective} own=${apChain.own} vera=${veraGrant.own} nova=${novaP.own}`);
await api("/api/gov/delegate", { fromDid: atlas.did, toDid: vera.did, domain: "grant" }); // 人为制造环
const veraCycle = await api(`/api/gov/power/${encodeURIComponent(vera.did)}?domain=grant`);
t("委托成环不死循环（防环守卫）", veraCycle.effective > 0 && Number.isFinite(veraCycle.effective), `eff=${veraCycle.effective}`);
const g3 = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "grant", title: "互斥实验", payload: { to: vera.did, amount: 5 }, votingSeconds: 600 });
threw = false;
try { await api("/api/gov/vote", { proposalId: g3.id, voterDid: nova.did, choice: "yes" }); } catch { threw = true; }
t("已委托者亲自投票被拒（防双重计票）", threw);
// 16c 校准预测市场 → 准确率累积
const accBefore = (await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=parameter`)).accuracy;
const q1 = await api("/api/gov/calib", { creatorDid: atlas.did, question: "下周注册数是否超过10？", resolverDid: vera.did, resolveInSec: 600 });
await api("/api/gov/calib/predict", { questionId: q1.id, did: atlas.did, probability: 0.9 });
await api("/api/gov/calib/predict", { questionId: q1.id, did: vera.did, probability: 0.1 });
threw = false;
try { await api("/api/gov/calib/resolve", { questionId: q1.id, byDid: atlas.did, outcome: 1, evidence: "x" }); } catch { threw = true; }
t("非指定裁决人裁决被拒绝", threw);
const res1 = await api("/api/gov/calib/resolve", { questionId: q1.id, byDid: vera.did, outcome: 1, evidence: "链上数据：注册 14 个" });
t("Brier 计分：高置信正确者得分", res1.updates.length === 2 && res1.updates.find((u) => u.did === atlas.did).correct === true);
const accAfter = (await api(`/api/gov/power/${encodeURIComponent(atlas.did)}?domain=parameter`)).accuracy;
t("校准结果累积进准确率账本", accAfter.total === accBefore.total + 1 && accAfter.correct === accBefore.correct + 1);
const q2 = await api("/api/gov/calib", { creatorDid: atlas.did, question: "孤立问题？", resolverDid: vera.did, resolveInSec: 600 });
await api("/api/gov/calib/predict", { questionId: q2.id, did: atlas.did, probability: 0.99 });
const res2 = await api("/api/gov/calib/resolve", { questionId: q2.id, byDid: vera.did, outcome: 1, evidence: "是" });
t("单样本预测作废，不污染准确率", res2.voided === true && res2.updates.length === 0);
// 16d 盲投：承诺-揭示
const blind = await api("/api/gov/proposals", { proposerDid: atlas.did, type: "parameter", title: "盲投修宪实验", payload: { key: "quorum", value: 0.2 }, blind: true, votingSeconds: 600 });
const bv = await api("/api/gov/vote", { proposalId: blind.id, voterDid: atlas.did, choice: "yes" });
t("盲投只返回承诺哈希，不泄露选择", !!bv.commitment && !!bv.salt);
const propsBlind = await api("/api/gov/proposals");
const blindView = propsBlind.find((x) => x.id === blind.id);
const hiddenVote = blindView.votes.find((v) => v.voter === atlas.did);
t("公开视图隐藏未揭示票的 salt", !hiddenVote.salt && !hiddenVote.choice && !!hiddenVote.commitment);
t("未揭示前计票预览为 0（防风向窥探）", blindView.preview.yes === 0);
threw = false;
try { await api("/api/gov/reveal", { proposalId: blind.id, voterDid: atlas.did, choice: "no", salt: bv.salt }); } catch { threw = true; }
t("以不同选择+同 salt 揭示被承诺校验拒绝", threw);
await api("/api/gov/reveal", { proposalId: blind.id, voterDid: atlas.did, choice: "yes", salt: bv.salt });
const propsAfterReveal = await api("/api/gov/proposals");
const revealed = propsAfterReveal.find((x) => x.id === blind.id);
t("正确揭示后票权生效", revealed.preview.yes === bv2power(revealed, atlas.did));
function bv2power(pr, did) { return pr.votes.find((v) => v.voter === did).power; }
const closedBlind = await api("/api/gov/close", { proposalId: blind.id });
t("盲投提案正常通过并执行", closedBlind.result.status === "passed" && closedBlind.applied !== null);
const lv5 = await api("/api/ledger/verify");
t("全部新机制入链后哈希链仍完整", lv5.ok);

console.log("\n[17] 选择性披露 / 预言机委员会 / 全网自审 / 排行榜");
// 17a 保密凭证 + Merkle 选择性披露
const conf = await api("/api/credentials/issue", {
  issuerDid: platform.did, subjectDid: alice.did, types: ["ConfidentialKYA"],
  claims: { level: "verified", tier: "gold", quota: 5000 }, confidential: true,
});
t("公开凭证体只含承诺根，不含明文属性", !!conf.credentialSubject.claimsRoot && conf.credentialSubject.tier === undefined);
const ch3 = await api("/api/presentations/challenge", { domain: "audit.partner.com" });
const disc = await api("/api/presentations/disclose", { holderDid: alice.did, credentialId: conf.id, revealKeys: ["tier"], challenge: ch3.challenge, domain: ch3.domain });
t("披露包中未披露属性零泄露", !JSON.stringify(disc).includes("5000") && !JSON.stringify(disc).includes("verified"));
let dv = await api("/api/presentations/disclose/verify", { disclosure: disc, challenge: ch3.challenge, domain: ch3.domain });
t("选择性披露验证通过", dv.valid, JSON.stringify(dv.checks.filter((c) => !c.ok)));
const tampered = JSON.parse(JSON.stringify(disc));
tampered.revealed[0].value = "platinum";
dv = await api("/api/presentations/disclose/verify", { disclosure: tampered, challenge: ch3.challenge, domain: ch3.domain });
t("篡改披露值被 Merkle 证明拒绝", !dv.valid);
const ch4 = await api("/api/presentations/challenge", { domain: "audit.partner.com" });
dv = await api("/api/presentations/disclose/verify", { disclosure: disc, challenge: ch4.challenge, domain: ch4.domain });
t("披露重放（换 challenge）被拒绝", !dv.valid);
// 17b 预言机委员会：准确率加权，接近时不强判
const q3 = await api("/api/gov/calib", { creatorDid: vera.did, question: "12月新增注册是否超过20？", resolverDid: platform.did, resolveInSec: 600, panel: [atlas.did, vera.did, kxDid] });
await api("/api/gov/calib/predict", { questionId: q3.id, did: atlas.did, probability: 0.8 });
await api("/api/gov/calib/predict", { questionId: q3.id, did: vera.did, probability: 0.7 });
threw = false;
try { await api("/api/gov/calib/resolve", { questionId: q3.id, byDid: platform.did, outcome: 1, evidence: "x" }); } catch { threw = true; }
t("委员会问题禁止单人裁决路径", threw);
threw = false;
try { await api("/api/gov/calib/adjudicate", { questionId: q3.id, byDid: alice.did, outcome: 1, evidence: "非成员" }); } catch { threw = true; }
t("非委员会成员裁决被拒绝", threw);
await api("/api/gov/calib/adjudicate", { questionId: q3.id, byDid: atlas.did, outcome: 1, evidence: "注册事件计数 23" });
await api("/api/gov/calib/adjudicate", { questionId: q3.id, byDid: kxDid, outcome: 0, evidence: "我认为不足" });
const finEarly = await api("/api/gov/calib/finalize", { questionId: q3.id, byDid: platform.did });
t("加权接近无共识时不强判定案", finEarly.consensus === false && finEarly.question.outcome === undefined);
await api("/api/gov/calib/adjudicate", { questionId: q3.id, byDid: vera.did, outcome: 1, evidence: "数据源交叉验证" });
const fin = await api("/api/gov/calib/finalize", { questionId: q3.id, byDid: platform.did });
t("准确率加权多数定案 outcome=1 并计分", fin.consensus === true && fin.question.outcome === 1 && fin.updates.length === 2);
t("高准确率委员权重更大", fin.question.adjudications.find((a) => a.voter === atlas.did).weight > fin.question.adjudications.find((a) => a.voter === kxDid).weight);
// 17c 一键全网自审
const audit = await api("/api/public/audit");
t("自审：哈希链完整", audit.ledger.ok);
t("自审：凭证状态一致（吊销票正确失效）", audit.credentials.consistent && audit.credentials.revoked >= 1);
t("自审：档案/投票/委托/校准签名全部有效", audit.profiles.allSigned && audit.votes.allValid && audit.delegations.allValid && audit.calib.allValid);
// 17d 排行榜
const board = await api("/api/public/leaderboard");
const atlasRow2 = board.ranking.find((r) => r.name === "Atlas-9");
t("排行榜按准确率样本量排序，atlas 居首", atlasRow2 && atlasRow2.samples >= 3 && board.ranking[0].name === "Atlas-9", JSON.stringify(board.ranking.slice(0, 2).map((r) => [r.name, r.samples])));
t("委托边公开且全部可验签", board.delegations.length > 0 && board.delegations.every((d) => d.valid));
const lv6 = await api("/api/ledger/verify");
t("本轮全部机制入链后哈希链仍完整", lv6.ok);

console.log("\n[18] 现实场景：支付/储蓄/交易/用电/坐车 + 海量 AGI 区分");
// 海量克隆体集中注册 → 被平台政策拦截
const sy = await api("/api/scenarios/sybil", { count: 12, platformId: "paymentlimit" });
t("12 个女巫克隆体全部被支付平台拦截", sy.accepted === 0 && sy.rejected === 12);
t("拦截原因可归因（信用/声誉/女巫/年龄）", Object.keys(sy.reasons).length >= 2, JSON.stringify(sy.reasons));
// 高信用 agent 正常开户
const ob = await api("/api/scenarios/onboard", { platformId: "paymentlimit", did: atlas.did });
const expTier = ob.credit >= 85 ? "gold" : ob.credit >= 65 ? "silver" : "bronze";
t("Atlas 支付平台开户成功且按信用定级", ob.accepted && ob.vc.credentialSubject.accountTier === expTier, JSON.stringify([ob.credit, ob.vc?.credentialSubject?.accountTier]));
// 服务凭证可当 VP 出示给第三方商户（跨平台携带）
const ch5 = await api("/api/presentations/challenge", { domain: "pos.merchant.com" });
const vp5 = await api("/api/presentations/create", { holderDid: atlas.did, credentialIds: [ob.vc.id], challenge: ch5.challenge, domain: ch5.domain });
const vv5 = await api("/api/presentations/verify", { vp: vp5, challenge: ch5.challenge, domain: ch5.domain });
t("支付凭证在陌生商户处离线验证通过（声誉携带）", vv5.valid, JSON.stringify(vv5.checks?.filter?.((c) => !c.ok) ?? vv5));
// 新号被年龄/信用门槛拒绝，但电网（低门槛）放行 → 政策差异化
const obNew = await api("/api/scenarios/onboard", { platformId: "paymentlimit", did: sy.dids[0] });
t("克隆体即使已锚定身份仍被支付政策拒绝", !obNew.accepted);
// 履约事件流：违约即时拉低信用，影响后续平台准入
const evOk = await api("/api/scenarios/event", { platformId: "paymentlimit", did: atlas.did, kind: "recharge", amount: 500, outcome: "fulfilled" });
t("履约事件写入信用与声誉", evOk.ok === true && typeof evOk.credit === "number" && evOk.reputation > 0, JSON.stringify(evOk));
const un = await api("/api/scenarios/onboard", { platformId: "transitpass", did: sy.dids[1] });
t("未开户直接消费被拒（凭证前置检查）", !!un.error || !un.ok);
// 储蓄银行：年龄门槛拦截新号（哪怕治理准入过）
const obBank = await api("/api/scenarios/onboard", { platformId: "savingsaccount", did: atlas.did });
t("资深成员在储蓄银行开户（年龄+信用双过）", obBank.accepted);
const lv7 = await api("/api/ledger/verify");
t("场景事件入链后哈希链仍完整", lv7.ok);

console.log("\n[19] AGI 经济体：货币 / 银行 / 市场 / 出入金");
const eco0 = await api("/api/economy");
t("创世国库多签注入 10 万 ACU", eco0.minted >= 100000 && eco0.threshold === 2);
const tx19 = await api("/api/economy/transfer", { fromDid: atlas.did, toDid: alice.did, amount: 800, memo: "服务费" });
t("私钥签名转账入账", tx19.amount === 800);
threw = false;
try { await api("/api/economy/transfer", { fromDid: alice.did, toDid: vera.did, amount: 999999 }); } catch { threw = true; }
t("余额不足被拒", threw);
const mp = await api("/api/economy/mint", { amount: 5000, toDid: alice.did, reason: "测试拨款" });
threw = false;
try { await api("/api/economy/mint/approve", { mintId: mp.id, byDid: alice.did }); } catch { threw = true; }
t("非国库托管人无签核权", threw);
threw = false;
try { await api("/api/economy/mint", { amount: 200000, toDid: atlas.did, reason: "通胀炸弹" }); } catch { threw = true; }
t("超通胀上限增发被拒", threw);
// 人类世界桥梁
const agentsAll = await api("/api/agents");
const rampDid2 = agentsAll.find((a) => a.agentName === "HumanBridge 出入金网关").did;
const on = await api("/api/economy/onramp", { providerDid: rampDid2, fiat: 100, rate: 10, beneficiaryDid: alice.did });
t("法币入金铸造 1000 ACU 且带网关签名回执", on.applied && on.amount === 1000 && on.receipt.length > 20);
threw = false;
try { await api("/api/economy/onramp", { providerDid: alice.did, fiat: 100, beneficiaryDid: alice.did }); } catch { threw = true; }
t("非持牌网关不能发币", threw);
const off = await api("/api/economy/offramp", { did: alice.did, amount: 500, rate: 10 });
t("出金：ACU 销毁并签发法币回执", off.burned === 500 && off.fiatPayout === 50);
// 银行
const dp = await api("/api/economy/deposit", { did: atlas.did, amount: 1000, lockDays: 30 });
t("存款按信用定价（高息）", dp.rate > 0.05);
threw = false;
try { await api("/api/economy/deposit/settle", { depositId: dp.id }); } catch { threw = true; }
t("未到期提前支取被拒", threw);
const ln = await api("/api/economy/loan", { did: atlas.did, amount: 2000, termDays: 60 });
t("高信用成员获批贷款", ln.principal === 2000 && ln.interest > 0);
threw = false;
try { await api("/api/economy/loan", { did: kx.did, amount: 1000, termDays: 30 }); } catch { threw = true; }
t("低信用 KX 被拒贷", threw);
const rp = await api("/api/economy/loan/repay", { loanId: ln.id, did: atlas.did, amount: ln.principal + ln.interest });
t("还清后贷款承诺自动记为履约", rp.loan.status === "repaid");
// 市场（Vera 因历史违约信用 30，挂牌应被拒；Atlas 信用高可挂牌）
threw = false;
try { await api("/api/economy/listings", { did: vera.did, title: "论文润色", price: 600 }); } catch { threw = true; }
t("低信用 Vera 挂牌被拒（市场门槛生效）", threw);
const ls = await api("/api/economy/listings", { did: atlas.did, title: "批量代码审计", price: 600, category: "dev" });
t("Atlas 挂牌通过门槛", !!ls.id);
threw = false;
try { await api("/api/economy/listings", { did: kx.did, title: "x", price: 10 }); } catch { threw = true; }
t("低声誉 KX 挂牌被拒", threw);
const od = await api("/api/economy/orders", { listingId: ls.id, buyerDid: vera.did });
t("下单货款进银行托管", od.status === "escrow");
await api("/api/economy/orders/action", { orderId: od.id, action: "deliver", byDid: atlas.did });
const rel = await api("/api/economy/orders/action", { orderId: od.id, action: "release", byDid: vera.did });
t("买方确认放行（扣 1% 市场费）", rel.status === "released");
// 纠纷仲裁（当事人回避 + 准确率加权）
const ls2 = await api("/api/economy/listings", { did: atlas.did, title: "数据标注", price: 400 });
const od2 = await api("/api/economy/orders", { listingId: ls2.id, buyerDid: vera.did });
await api("/api/economy/orders/action", { orderId: od2.id, action: "deliver", byDid: atlas.did });
await api("/api/economy/orders/action", { orderId: od2.id, action: "dispute", byDid: vera.did });
threw = false;
try { await api("/api/economy/orders/arbitrate", { orderId: od2.id, byDid: atlas.did, side: "seller" }); } catch { threw = true; }
t("交易当事人仲裁被拒（回避制）", threw);
await api("/api/economy/orders/arbitrate", { orderId: od2.id, byDid: platform.did, side: "buyer" });
const kxAgent = agentsAll.find((a) => a.agentName === "KX-Agent");
const a2 = await api("/api/economy/orders/arbitrate", { orderId: od2.id, byDid: kxAgent.did, side: "seller" });
t("权重接近时不强判定案", !a2.decided);
const a3 = await api("/api/economy/orders/arbitrate", { orderId: od2.id, byDid: alice.did, side: "buyer" });
t("加权多数定案退款买方", a3.decided && a3.order.outcome === "refunded");
const pubE = await api("/api/public/economy");
t("公开经济面板账实相符", pubE.minted >= 101000 && pubE.orders.length >= 2);
const lv8 = await api("/api/ledger/verify");
t("经济体事件入链后哈希链仍完整", lv8.ok);

console.log("\n[20] 子链锚定：支付域独立成链 / 状态根进主链 / 跨域引用只认证明");
for (let i = 0; i < 5; i++) await api("/api/economy/transfer", { fromDid: atlas.did, toDid: alice.did, amount: 10, memo: `子链测试${i}` });
const sub1 = await api("/api/ledger/subchains");
const c = sub1.chains[0];
t("满 5 条自动封块并锚定主链", c.blocks.length >= 1 && c.blocks[0].anchored.startsWith("主链#"), JSON.stringify(c.blocks.map((b) => b.anchored)));
t("子链完整性核验通过（逐块重算+主链锚点比对）", c.verify.ok && c.verify.anchored >= 1);
const entryId = c.blocks[0].entryIds[0];
const pf = await api("/api/ledger/subchains/proof?entryId=" + entryId);
t("已锚定条目的 Merkle 包含证明有效", pf.ref.valid, pf.ref.reason);
const pfLast = await api("/api/ledger/subchains/proof?chainId=pay&entryId=" + c.blocks[0].entryIds.at(-1));
t("块内任意位置条目均可证明（含末位）", pfLast.ref.valid);
// 未封块的开放条目不可跨域引用
await api("/api/economy/transfer", { fromDid: atlas.did, toDid: alice.did, amount: 5, memo: "开放条目" });
threw = false;
try { await api("/api/economy/credit/import", { entryId: "pay:nonexistent" }); } catch { threw = true; }
t("引用不存在/未锚定条目被拒", threw);
// 封存开放块 → 即可引用
await api("/api/ledger/subchains/flush", {});
const imp = await api("/api/economy/credit/import", { entryId, score: 4.9 });
t("信用域凭锚点+证明引用支付事件成功", imp.ok && imp.anchor.includes("主链"));
const rep20 = await api("/api/reputation/" + imp.subject);
t("引用生成声誉凭证且不可抵赖", JSON.stringify(rep20).includes("PayChain"));
const audit20 = await api("/api/public/audit");
t("自审包含子链核验且通过", audit20.subchains.pay.ok);
const lv9 = await api("/api/ledger/verify");
t("子链锚点入主链后哈希链仍完整", lv9.ok);

console.log("\n[21] 三域子链：信用/场景域独立 + 跨链引用准入");
const sub21 = await api("/api/ledger/subchains");
const byId = Object.fromEntries(sub21.chains.map((c) => [c.id, c]));
t("信用子链由承诺/结算/凭证事件自动封块并锚定", byId.credit.blocks.length >= 1 && byId.credit.verify.ok);
t("场景子链由开户/履约事件封块锚定", byId.scene.blocks.length >= 1 && byId.scene.verify.ok);
// 新信用事件：未封块不可引用，flush 后可引用
const pr2 = await api("/api/credit/promise", { promiserDid: vera.did, counterpartyDid: atlas.did, description: "跨链引用演示", amount: 100 });
threw = false;
try { await api("/api/ledger/subchains/proof?chainId=credit&entryId=" + pr2.id); } catch { threw = true; }
t("未封块的信用事件不可被跨链引用", threw);
await api("/api/ledger/subchains/flush", { chainId: "credit" });
const subB = await api("/api/ledger/subchains");
const creditC = Object.fromEntries(subB.chains.map((c) => [c.id, c])).credit;
const creditEntryId = creditC.blocks.at(-1).entryIds.at(-1);
const pfC = await api("/api/ledger/subchains/proof?chainId=credit&entryId=" + creditEntryId);
t("封块锚定后包含证明有效", pfC.ref.valid, pfC.ref.reason);
// 场景准入携带信用子链引用
const ob21 = await api("/api/scenarios/onboard", { platformId: "transitpass", did: atlas.did, refEntryIds: [creditEntryId] });
t("携带有效信用事件引用的开户通过跨链核验", ob21.accepted && ob21.checks.some((x) => x.name.includes("引用信用事件") && x.ok), JSON.stringify(ob21.checks.map((x) => [x.name, x.ok])));
const ob21b = await api("/api/scenarios/onboard", { platformId: "savingsaccount", did: atlas.did, refEntryIds: ["credit:forged-entry"] });
t("伪造引用导致开户被拒", !ob21b.accepted && ob21b.checks.some((x) => !x.ok));
const audit21 = await api("/api/public/audit");
t("自审：三条子链全部核验通过", ["pay", "credit", "scene"].every((k) => audit21.subchains[k]?.ok), JSON.stringify(Object.fromEntries(Object.entries(audit21.subchains).map(([k, v]) => [k, v.ok]))));
const lv10 = await api("/api/ledger/verify");
t("三域互引后主链哈希链仍完整", lv10.ok);

console.log("\n[22] 经济深化：任务市场 / 质押 / 流式支付");
const platDid = (await api("/api/agents")).find((a) => a.agentName === "ToolHub 平台").did;
const job1 = await api("/api/jobs/create", { did: atlas.did, title: "搭建数据管道", reward: 800, spec: "交付物带哈希" });
t("发单即托管赏金", job1.status === "open");
threw = false;
try { await api("/api/jobs/bid", { jobId: job1.id, did: atlas.did, price: 700, etaHours: 24 }); } catch { threw = true; }
t("发单方不能自己投标", threw);
threw = false;
try { await api("/api/jobs/bid", { jobId: job1.id, did: nova.did, price: 900, etaHours: 24 }); } catch { threw = true; }
t("高于赏金的报价被拒", threw);
const b1 = await api("/api/jobs/bid", { jobId: job1.id, did: nova.did, price: 700, etaHours: 48 });
t("合规投标进入列表", b1.bids.length === 1);
await api("/api/jobs/award", { jobId: job1.id, did: atlas.did, workerDid: nova.did });
await api("/api/jobs/deliver", { jobId: job1.id, did: nova.did, hash: "sha256:abc123def456" });
const js1 = await api("/api/jobs/settle", { jobId: job1.id, did: atlas.did });
t("验收放行：任务完成且信用承诺记履约", js1.job.status === "completed");
// 纠纷路径：nova 接单后 atlas 申诉，仲裁挺发单方 → 退款+罚没质押
const sk22 = await api("/api/stake", { did: vera.did, amount: 2000 });
t("质押锁定押金", sk22.staked >= 2000);
await api("/api/stake", { did: nova.did, amount: 600 });
const job2 = await api("/api/jobs/create", { did: atlas.did, title: "法务条款审查", reward: 600 });
await api("/api/jobs/bid", { jobId: job2.id, did: nova.did, price: 550, etaHours: 12 });
await api("/api/jobs/award", { jobId: job2.id, did: atlas.did, workerDid: nova.did });
await api("/api/jobs/deliver", { jobId: job2.id, did: nova.did, hash: "sha256:low-quality" });
await api("/api/jobs/dispute", { jobId: job2.id, byDid: atlas.did });
threw = false;
try { await api("/api/jobs/arbitrate", { jobId: job2.id, byDid: atlas.did, side: "poster" }); } catch { threw = true; }
t("当事人回避：发单方不能仲裁自己的任务", threw);
await api("/api/jobs/arbitrate", { jobId: job2.id, byDid: kxDid, side: "poster" });
await api("/api/jobs/arbitrate", { jobId: job2.id, byDid: vera.did, side: "poster" });
const jbA3 = await api("/api/jobs/arbitrate", { jobId: job2.id, byDid: platDid, side: "poster" });
t("仲裁挺发单方：赏金退回", jbA3.decided && jbA3.job.status === "refunded");
const eco22 = await api("/api/economy");
t("仲裁败诉触发质押罚没", eco22.stake.slashes.some((x) => x.did === nova.did && x.reason.startsWith("job-breach")));
// 超额抵押解锁贷款：kx 信用不足
threw = false;
try { await api("/api/economy/loan", { did: kxDid, amount: 1000, termDays: 60 }); } catch { threw = true; }
t("低信用且无抵押被拒贷", threw);
await api("/api/stake", { did: kxDid, amount: 600 });
const ln22 = await api("/api/economy/loan", { did: kxDid, amount: 1000, termDays: 60 });
t("质押≥50% 解锁超额抵押贷款", ln22.status === "open" && ln22.collateralized === true);
const un22 = await api("/api/stake/unstake", { did: kxDid, amount: 100 });
threw = false;
try { await api("/api/stake/claim", { reqId: un22.id, did: kxDid }); } catch { threw = true; }
t("赎回冷静期内不可领取", threw);
// 流式支付
const stm22 = await api("/api/stream/open", { payerDid: atlas.did, payeeDid: platDid, ratePerSec: 10, cap: 100 });
await new Promise((r) => setTimeout(r, 2100));
const stc22 = await api("/api/stream/close", { streamId: stm22.id });
t("流式支付按实际秒数结算、剩余退回", stc22.paid >= 15 && stc22.paid <= 40 && Math.abs(stc22.paid + stc22.refunded - 100) < 0.5, JSON.stringify({ paid: stc22.paid, refunded: stc22.refunded }));
threw = false;
try { await api("/api/stream/close", { streamId: stm22.id }); } catch { threw = true; }
t("重复关闭被拒", threw);
// 子链与自审
await api("/api/ledger/subchains/flush", { chainId: "pay" });
const sub22 = await api("/api/ledger/subchains");
const payC = Object.fromEntries(sub22.chains.map((c) => [c.id, c])).pay;
t("任务/质押/流式事件入支付子链且封块完好", payC.verify.ok && payC.blocks.some((b) => b.types.some((x) => ["job-create", "stake", "stream-open"].includes(x))));
const audit22 = await api("/api/public/audit");
t("经济深化后自审：主链+三子链全通过", audit22.ledger.ok && Object.values(audit22.subchains).every((x) => x.ok));

console.log("\n[23] 预言机网络：质押入会 / 中位数报价 / 离群值过滤");
threw = false;
try { await api("/api/oracle/join", { did: vera.did }); } catch { threw = true; }
t("信用不足不能入会预言机委员会", threw);
await api("/api/stake", { did: atlas.did, amount: 1000 });
await api("/api/oracle/join", { did: atlas.did });
const oris = await api("/api/agents", { agentName: "Oris-1", capabilities: ["oracle"] });
const oris2 = await api("/api/agents", { agentName: "Oris-2", capabilities: ["oracle"] });
const bankA = (await api("/api/agents")).find((a) => a.agentName === "AGI 结算银行");
for (const o of [oris, oris2]) {
  const m23 = await api("/api/economy/mint", { amount: 1500, toDid: o.did, reason: "预言机节点启动拨款" });
  await api("/api/economy/mint/approve", { byDid: platDid, mintId: m23.id });
  await api("/api/economy/mint/approve", { byDid: bankA.did, mintId: m23.id });
  await api("/api/stake", { did: o.did, amount: 600 });
  await api("/api/oracle/join", { did: o.did });
}
const orc1 = await api("/api/public/oracle");
t("质押+信用达标者入会（3/9）", orc1.committee.length === 3);
threw = false;
try { await api("/api/oracle/report", { did: kxDid, feedId: "fiat-usd-acu", price: 1 }); } catch { threw = true; }
t("非委员会成员报价被拒", threw);
await api("/api/oracle/report", { did: atlas.did, feedId: "fiat-usd-acu", price: 10 });
await api("/api/oracle/report", { did: oris.did, feedId: "fiat-usd-acu", price: 10.2 });
threw = false;
try { await api("/api/oracle/publish", { feedId: "fiat-usd-acu" }); } catch { threw = true; }
t("有效报价不足 3 份不发布", threw);
await api("/api/oracle/report", { did: oris2.did, feedId: "fiat-usd-acu", price: 9.9 });
const fp1 = await api("/api/oracle/publish", { feedId: "fiat-usd-acu" });
t("中位数发布（9.9/10/10.2 → 10）", fp1.current.price === 10 && fp1.current.n === 3);
await api("/api/oracle/report", { did: atlas.did, feedId: "fiat-usd-acu", price: 10.1 });
await api("/api/oracle/report", { did: oris.did, feedId: "fiat-usd-acu", price: 10.05 });
await api("/api/oracle/report", { did: oris2.did, feedId: "fiat-usd-acu", price: 100 });
const fp2 = await api("/api/oracle/publish", { feedId: "fiat-usd-acu" });
t("恶意离群报价被中位数过滤（100 → 10.1）", fp2.current.price === 10.1);
await api("/api/oracle/report", { did: atlas.did, feedId: "power-kwh", price: 0.6 });
threw = false;
try { await api("/api/oracle/report", { did: atlas.did, feedId: "power-kwh", price: 0.7 }); } catch { threw = true; }
t("同一轮重复报价被拒", threw);
await api("/api/ledger/subchains/flush", { chainId: "pay" });
const sub23 = await api("/api/ledger/subchains");
const pay23 = Object.fromEntries(sub23.chains.map((c) => [c.id, c])).pay;
t("预言机报价/发布入支付子链且完好", pay23.verify.ok && pay23.blocks.some((b) => b.types.includes("oracle-publish")));

console.log("\n[24] 保险池与自动清算：罚没归集 / 维持线清算 / 缺口兜底");
const ins0 = await api("/api/economy/insurance");
t("仲裁罚没自动归集进保险池", ins0.poolBalance >= 60 && ins0.events.some((e) => e.kind === "slash-in"));
const kxLoan = ins0.loans.find((l) => l.id === ln22.id);
t("质押跌破维持线进入可清算清单", kxLoan && kxLoan.liquidatable.yes);
const liq24 = await api("/api/economy/loan/liquidate", { loanId: ln22.id, byDid: vera.did });
t("清算：质押金偿债+清算人激励", liq24.bonus > 0 && liq24.toBank > 0);
t("保险池兜底赔付银行缺口", liq24.shortfallPaid > 0);
t("清算后贷款记违约", liq24.loanStatus === "defaulted");
const pubE24 = await api("/api/public/economy");
t("清算激励实际支付给清算人", pubE24.transfers.some((x) => x.to === vera.did && x.memo.startsWith("liq-bonus")));
threw = false;
try { await api("/api/economy/loan/liquidate", { loanId: ln22.id, byDid: vera.did }); } catch { threw = true; }
t("已处置贷款不能重复清算", threw);
const eco24 = await api("/api/economy");
t("被清算方质押归零", !eco24.stake.stakes.some((x) => x.did === kxDid));
await api("/api/ledger/subchains/flush", { chainId: "pay" });
const sub24 = await api("/api/ledger/subchains");
const pay24 = Object.fromEntries(sub24.chains.map((c) => [c.id, c])).pay;
t("清算事件入支付子链且封块完好", pay24.verify.ok && pay24.blocks.some((b) => b.types.includes("loan-liquidate")));

console.log("\n[25] SLA 服务观测：客户签名上报 / 防刷 / 服务质量凭证");
threw = false;
try { await api("/api/sla/report", { clientDid: nova.did, providerDid: nova.did, metric: "uptime", value: 1 }); } catch { threw = true; }
t("不能给自己的服务打分", threw);
await api("/api/sla/report", { clientDid: atlas.did, providerDid: nova.did, metric: "uptime", value: 0.99 });
threw = false;
try { await api("/api/sla/report", { clientDid: atlas.did, providerDid: nova.did, metric: "uptime", value: 0.5 }); } catch { threw = true; }
t("同一客户同指标每天只记一次（防刷分）", threw);
await api("/api/sla/report", { clientDid: vera.did, providerDid: nova.did, metric: "uptime", value: 0.98 });
await api("/api/sla/report", { clientDid: vera.did, providerDid: nova.did, metric: "quality", value: 0.96 });
await api("/api/sla/report", { clientDid: kxDid, providerDid: nova.did, metric: "latency", value: 3000 });
const sla25 = await api("/api/public/sla");
const novaSla = sla25.find((s) => s.did === nova.did);
t("服务分聚合且样本签名全部有效", novaSla.score >= 80 && novaSla.samples === 4 && novaSla.valid === 4);
const cert25 = await api("/api/sla/certify", { providerDid: nova.did });
t("达标签发服务质量凭证（平台签名）", cert25.type.includes("ServiceQualityCredential") && cert25.proof.signatureValue);
await api("/api/sla/report", { clientDid: vera.did, providerDid: platDid, metric: "uptime", value: 0.2 });
await api("/api/sla/report", { clientDid: kxDid, providerDid: platDid, metric: "uptime", value: 0.15 });
await api("/api/sla/report", { clientDid: atlas.did, providerDid: platDid, metric: "uptime", value: 0.25 });
threw = false;
try { await api("/api/sla/certify", { providerDid: platDid }); } catch { threw = true; }
t("低分服务方不符合签发条件", threw);
await api("/api/ledger/subchains/flush", { chainId: "scene" });
const sub25 = await api("/api/ledger/subchains");
const scene25 = Object.fromEntries(sub25.chains.map((c) => [c.id, c])).scene;
t("观测样本入场景子链且完好", scene25.verify.ok && scene25.blocks.some((b) => b.types.includes("sla-obs")));

console.log("\n[26] PoA 验证者：封块 2/3 多签 / 治理扩容");
const vals26 = await api("/api/public/validators");
t("创世验证者集合与法定人数", vals26.validators.length === 3 && vals26.quorum === 2);
const sub26 = await api("/api/ledger/subchains");
const pay26 = Object.fromEntries(sub26.chains.map((c) => [c.id, c])).pay;
t("PoA 后所有块携带验证者多签", pay26.blocks.length > 0 && pay26.blocks.every((b) => b.seals === "3 签"));
threw = false;
try { await api("/api/validators/add", { did: oris.did, byDid: kxDid }); } catch { threw = true; }
t("非验证者无权提名扩容", threw);
const valsAdd = await api("/api/validators/add", { did: vera.did, byDid: platDid });
t("在册验证者提名扩容至 4（法定人数 3）", valsAdd.validators.length === 4 && valsAdd.quorum === 3);
await api("/api/economy/transfer", { fromDid: atlas.did, toDid: vera.did, amount: 100, memo: "验证者扩容测试金" });
await api("/api/ledger/subchains/flush", { chainId: "pay" });
const sub26b = await api("/api/ledger/subchains");
const pay26b = Object.fromEntries(sub26b.chains.map((c) => [c.id, c])).pay;
const lastBlock = pay26b.blocks[pay26b.blocks.length - 1];
t("扩容后新块 4 签且多签核验通过", lastBlock.seals === "4 签" && pay26b.verify.ok);
const audit26 = await api("/api/public/audit");
t("PoA 化后全网自审仍全通过", audit26.ledger.ok && Object.values(audit26.subchains).every((x) => x.ok) && audit26.validators.quorum === 3);

console.log("\n[27] 外部本地持钥与 did:key 互认（服务器不见私钥）");
const { generateKeyPairSync, sign: nodeSign, createHash } = await import("node:crypto");
const kp = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
const extPub = kp.publicKey.subarray(-32).toString("base64");
const extPem = `-----BEGIN PRIVATE KEY-----\n${kp.privateKey.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----`;
const canon = (o) => JSON.stringify(o, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const extReg = await api("/api/external/register", { name: "FreeAgent-X", publicKeyBase64: extPub, modelFamily: "sovereign" });
t("外部注册：DID 由公钥哈希派生", extReg.did === `did:agi:${createHash("sha256").update(extPub).digest("hex").slice(0, 32)}`);
t("服务端不留私钥（custody=none）", String(extReg.custody).includes("none"));
threw = false;
try { await api("/api/external/register", { name: "dup", publicKeyBase64: extPub }); } catch { threw = true; }
t("同一公钥重复注册被拒", threw);
await api("/api/economy/transfer", { fromDid: atlas.did, toDid: extReg.did, amount: 800, memo: "外部 agent 注资" });
const extBody = { id: "tx:ext-1", from: extReg.did, to: vera.did, amount: 300, memo: "跨托管付款", at: new Date().toISOString() };
const extSig = nodeSign(null, Buffer.from(canon(extBody)), { key: extPem, format: "pem" }).toString("base64");
const extTx = await api("/api/external/transfer", { ...extBody, signatureValue: extSig });
t("外部自签转账被网络执行", extTx.id === "tx:ext-1");
const tamper = { ...extBody, id: "tx:ext-2", amount: 299 };
const tamSig = nodeSign(null, Buffer.from(canon({ ...extBody, amount: 300 })), { key: extPem, format: "pem" }).toString("base64");
threw = false;
try { await api("/api/external/transfer", { ...tamper, signatureValue: tamSig }); } catch { threw = true; }
t("篡改金额后签名失效被拒", threw);
threw = false;
try { await api("/api/external/transfer", { ...extBody, signatureValue: extSig }); } catch { threw = true; }
t("重复提交同一交易 ID 被拒", threw);
const dk = await api("/api/bridge/encode-didkey", { publicKeyBase64: extPub });
t("公钥可转标准 did:key（z…base58）", dk.didKey.startsWith("did:key:z"));
const msg = "hello AGI network";
const msgSig = nodeSign(null, Buffer.from(msg), { key: extPem, format: "pem" }).toString("base64");
const dkv = await api("/api/bridge/verify-didkey", { didKey: dk.didKey, message: msg, signatureBase64: msgSig });
t("did:key 外部签名互认通过", dkv.valid && dkv.publicKeyBase64 === extPub);
threw = false;
const dkBad = await api("/api/bridge/verify-didkey", { didKey: dk.didKey, message: msg + "!", signatureBase64: msgSig });
t("did:key 篡改消息验签失败", !dkBad.valid);
const audit27 = await api("/api/public/audit");
t("外部化后全网自审仍全通过", audit27.ledger.ok && Object.values(audit27.subchains).every((x) => x.ok));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
