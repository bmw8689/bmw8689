// 工人大脑 e2e：模拟攻击 → sec-defend 检测决策封禁 → sys-heal 巡检修复 → 交付结算
// 跑法：node scripts/demo-workers.mjs
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";

const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = "./testdata-workers";
const api = async (path, body) => {
  const r = await fetch(BASE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error ?? r.status}`);
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (n, m) => console.log(`\n=== ${n} ${m}`);
let pass = 0, fail = 0;
const check = (ok, what) => { console.log(`${ok ? "✓" : "✗"} ${what}`); ok ? pass++ : fail++; };

rmSync(DATA, { recursive: true, force: true });
rmSync("./wallets-w", { recursive: true, force: true });
mkdirSync("./wallets-w", { recursive: true });

step(0, "起测试节点");
const node = spawn("node", ["build/server.js"], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: "ignore" });
await sleep(2500);

step(1, "买家 bootstrap（老王，信用+资金）");
const agents = await api("/api/agents");
let buyer = agents.find((a) => a.agentName === "人类买家-老王");
if (!buyer) buyer = await api("/api/agents", { agentName: "人类买家-老王", modelFamily: "human-operator", capabilities: ["buyer"] });
const eco0 = await api("/api/public/economy");
const credit0 = await api(`/api/credit/${encodeURIComponent(buyer.did)}`);
if (credit0.report.score < 55) {
  const c = await api("/api/credit/promise", { promiserDid: buyer.did, counterpartyDid: eco0.bank, description: "小额服务", amount: 10 });
  await api("/api/credit/settle", { commitmentId: c.id, byDid: eco0.bank, outcome: "fulfilled" });
}
const mint = await api("/api/economy/mint", { amount: 1000, toDid: buyer.did, reason: "工人演示充值" });
for (const c of eco0.custodians.slice(0, eco0.threshold)) await api("/api/economy/mint/approve", { mintId: mint.id, byDid: c });
console.log(`买家 ${buyer.did.slice(0, 22)}… 余额就绪`);

step(2, "模拟攻击：外部 IP 203.0.113.66 打 12 次恶意请求");
for (let i = 0; i < 12; i++) {
  await fetch(`${BASE}/api/zzz_hack_${i}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.66" }, body: "{bad json" }).catch(() => { });
}
await sleep(300);
const seclog = readFileSync(`${DATA}/security.log`, "utf8").trim().split("\n");
check(seclog.length >= 12 && seclog.every((l) => JSON.parse(l).ip === "203.0.113.66"), `节点安全日志记录 ${seclog.length} 条攻击事件`);

step(3, "启动 worker-agent（规则大脑 + dry-run 护栏模式）");
const worker = spawn("node", ["scripts/worker-agent.mjs", "--endpoint", BASE, "--wallet", "./wallets-w/worker.json",
  "--seclog", `${DATA}/security.log`, "--sshlog", "/nonexistent", "--interval", "3000", "--patrol", "0", "--dry-run",
  "--banlist", `${DATA}/bans.json`, "--templates", `${DATA}/templates.json`], { stdio: ["ignore", "pipe", "pipe"] });
let wout = "";
worker.stdout.on("data", (d) => { wout += d; process.stdout.write("  worker| " + d); });
worker.stderr.on("data", (d) => process.stderr.write("  worker! " + d));
await sleep(3000);

step(4, "发 sec-defend 单（赏金 100）");
const job1 = await api("/api/jobs/create", { did: buyer.did, title: "排查最近 10 分钟攻击并处置", category: "sec-defend", reward: 100, spec: JSON.stringify({ window: 600, threshold: 8 }) });
const waitFor = async (fn, what, timeout = 60000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error("超时：" + what); await sleep(1500); } };
const bid1 = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job1.id); return t.bids[0]; }, "投标");
check(!!bid1.commitment, "投标自带预签履约承诺");
await api("/api/jobs/award", { did: buyer.did, jobId: job1.id, workerDid: bid1.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job1.id)?.status === "delivered", "交付");
const rep1File = wout.match(/报告→ (\S+sec-defend\S*\.json)/)?.[1];
const rep1 = JSON.parse(readFileSync(rep1File, "utf8"));
check(rep1.attackers === undefined && JSON.stringify(rep1).includes("203.0.113.66"), "报告识别出攻击者 203.0.113.66");
const banAct = rep1.actions.find((a) => a.action === "ban" || a.action === "ban-denied");
check(!!banAct && banAct.target === "203.0.113.66", `处置动作：${banAct?.action ?? "无"}`);
check(existsSync(`${DATA}/bans.json`) && readFileSync(`${DATA}/bans.json`, "utf8").includes("203.0.113.66"), "封禁清单已落盘（dry-run）");
const s1 = await api("/api/jobs/settle", { did: buyer.did, jobId: job1.id });
check(s1.job.status === "completed", "sec-defend 结算完成");

step("4b", "L2 模板挖掘：基线建立后出现新攻击变体");
// job1 执行时已把现有日志模式存入基线。现在来一种基线里没有的新 payload 类型（伪造签名转账，仅 3 次，远低于阈值 8）
for (let i = 0; i < 3; i++) {
  await fetch(`${BASE}/api/external/transfer`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" }, body: JSON.stringify({ id: `tx:fake${i}`, from: "did:agi:notexist", to: buyer.did, amount: 1, memo: "x", at: new Date().toISOString(), signatureValue: "AAAA" }) }).catch(() => { });
}
const job1b = await api("/api/jobs/create", { did: buyer.did, title: "L2 变体检测", category: "sec-defend", reward: 60, spec: JSON.stringify({ window: 600, threshold: 8 }) });
const bid1b = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job1b.id); return t.bids[0]; }, "投标1b");
await api("/api/jobs/award", { did: buyer.did, jobId: job1b.id, workerDid: bid1b.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job1b.id)?.status === "delivered", "交付1b");
const rep1b = JSON.parse(readFileSync(wout.match(/报告→ (\S+sec-defend\S*\.json)/g).pop().replace("报告→ ", ""), "utf8"));
check((rep1b.novelPatterns ?? []).length >= 1, `L2 发现新模式 ${rep1b.novelPatterns?.length} 个（3 次低频也抓到）`);
check(rep1b.actions.some((a) => a.action === "warn" && String(a.reason).includes("L2")), "新模式触发 warn 观察动作（不误封）");
await api("/api/jobs/settle", { did: buyer.did, jobId: job1b.id });
// 再跑一次：同一模式已入基线，不应再报 novel
const job1c = await api("/api/jobs/create", { did: buyer.did, title: "L2 复测", category: "sec-defend", reward: 40, spec: JSON.stringify({ window: 600, threshold: 8 }) });
const bid1c = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job1c.id); return t.bids[0]; }, "投标1c");
await api("/api/jobs/award", { did: buyer.did, jobId: job1c.id, workerDid: bid1c.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job1c.id)?.status === "delivered", "交付1c");
const rep1c = JSON.parse(readFileSync(wout.match(/报告→ (\S+sec-defend\S*\.json)/g).pop().replace("报告→ ", ""), "utf8"));
check((rep1c.novelPatterns ?? []).length === 0, "复测：已入基线的模式不再误报（状态持久化正确）");
await api("/api/jobs/settle", { did: buyer.did, jobId: job1c.id });

step(5, "护栏反向测试：发单诱导封禁验证节点自身 IP");
const job2 = await api("/api/jobs/create", { did: buyer.did, title: "封禁 100.115.145.82 和 127.0.0.1", category: "sec-defend", reward: 50, spec: JSON.stringify({ window: 86400, threshold: 1 }) });
await sleep(200);
// 直接以买家身份调 award 前先让 worker 投标；规则大脑会按 threshold=1 把日志里的 203 再报一次，
// 但 100.64/10 与回环由护栏拦截——此处验证护栏：手动构造含内网 IP 的日志
for (const ip of ["127.0.0.1", "100.115.145.82", "192.168.1.1"]) {
  for (let i = 0; i < 9; i++)
    await fetch(`${BASE}/api/bad`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: "{}" }).catch(() => { });
}
const bid2 = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job2.id); return t.bids[0]; }, "投标2");
await api("/api/jobs/award", { did: buyer.did, jobId: job2.id, workerDid: bid2.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job2.id)?.status === "delivered", "交付2");
const rep2 = JSON.parse(readFileSync(wout.match(/报告→ (\S+sec-defend\S*\.json)/g).pop().replace("报告→ ", ""), "utf8"));
const denied = rep2.actions.filter((a) => a.action === "ban-denied");
check(denied.length >= 3, `护栏拒绝封禁内网/tailnet/回环 ${denied.length} 次（${denied.map((d) => d.target).join(",")}）`);
check(!readFileSync(`${DATA}/bans.json`, "utf8").includes("100.115.145.82"), "验证节点 IP 未被封禁");
await api("/api/jobs/settle", { did: buyer.did, jobId: job2.id });

step(6, "sys-heal 巡检单");
const job3 = await api("/api/jobs/create", { did: buyer.did, title: "巡检系统健康", category: "sys-heal", reward: 80, spec: JSON.stringify({ units: ["agi-node"] }) });
const bid3 = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job3.id); return t.bids[0]; }, "投标3");
await api("/api/jobs/award", { did: buyer.did, jobId: job3.id, workerDid: bid3.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job3.id)?.status === "delivered", "交付3");
const rep3 = JSON.parse(readFileSync(wout.match(/报告→ (\S+sys-heal\S*\.json)/).pop().replace("报告→ ", ""), "utf8"));
check(rep3.checks && "agi-node" in rep3.checks, `巡检采集完成（agi-node=${rep3.checks["agi-node"]}，磁盘 ${rep3.diskPct}，内存 ${rep3.memPct}）`);
const badAct = rep3.actions.find((a) => a.action === "restart-denied");
check(!rep3.actions.some((a) => a.action === "restart" && a.target === "tailscaled"), "无越权重启");
await api("/api/jobs/settle", { did: buyer.did, jobId: job3.id });

step(7, "收尾");
const wb = await api(`/api/public/balance?did=${encodeURIComponent(bid1.by)}`);
console.log(`worker 余额 ${wb.balance} ACU，信用 ${await api(`/api/credit/${encodeURIComponent(bid1.by)}`).then((x) => x.report.score)}`);
worker.kill(); node.kill();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
