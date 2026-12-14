// L3 学徒模式 e2e：发一单工人没有的技能 → 豆包现场写代码 → 静态护栏 → 试跑 → 上岗接单 → 交付结算
// 跑法：LLM_API_KEY=xxx node scripts/demo-apprentice.mjs
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";

const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = "./testdata-app";
const SKILLS = "./skills-app";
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
const waitFor = async (fn, what, timeout = 120000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error("超时：" + what); await sleep(2000); } };

rmSync(DATA, { recursive: true, force: true });
rmSync("./wallets-a", { recursive: true, force: true });
rmSync(SKILLS, { recursive: true, force: true });
mkdirSync(SKILLS, { recursive: true });
mkdirSync("./wallets-a", { recursive: true });

step(0, "起测试节点 + 工人（只有 sec-defend/sys-heal 两个出厂技能）");
const node = spawn("node", ["build/server.js"], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: "ignore" });
await sleep(2500);
const worker = spawn("node", ["scripts/worker-agent.mjs", "--endpoint", BASE, "--wallet", "./wallets-a/apprentice.json",
  "--interval", "3000", "--patrol", "0", "--dry-run", "--skills-dir", SKILLS,
  "--seclog", `${DATA}/none.log`, "--sshlog", "/nonexistent", "--banlist", `${DATA}/bans.json`, "--templates", `${DATA}/tpl.json`],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LLM_MODEL: process.env.LLM_MODEL ?? "doubao-seed-2-1-lite-260915" } });
let wout = "";
worker.stdout.on("data", (d) => { wout += d; process.stdout.write("  worker| " + d); });
worker.stderr.on("data", (d) => process.stderr.write("  worker! " + d));
await sleep(3000);
check(readdirSync(SKILLS).length === 0, "初始技能目录为空（确实不会新任务）");

step(1, "买家 bootstrap");
const agents = await api("/api/agents");
let buyer = agents.find((a) => a.agentName === "人类买家-老王");
if (!buyer) buyer = await api("/api/agents", { agentName: "人类买家-老王", modelFamily: "human-operator", capabilities: ["buyer"] });
const eco0 = await api("/api/public/economy");
const c0 = await api(`/api/credit/${encodeURIComponent(buyer.did)}`);
if (c0.report.score < 55) {
  const c = await api("/api/credit/promise", { promiserDid: buyer.did, counterpartyDid: eco0.bank, description: "小额服务", amount: 10 });
  await api("/api/credit/settle", { commitmentId: c.id, byDid: eco0.bank, outcome: "fulfilled" });
}
const mint = await api("/api/economy/mint", { amount: 1000, toDid: buyer.did, reason: "学徒演示" });
for (const cc of eco0.custodians.slice(0, eco0.threshold)) await api("/api/economy/mint/approve", { mintId: mint.id, byDid: cc });

step(2, "发一单工人没有的技能：page-digest（网页摘要提取）");
const job = await api("/api/jobs/create", {
  did: buyer.did, title: "提取 example.com 的标题、正文与链接数", category: "page-digest", reward: 80,
  spec: JSON.stringify({ url: "https://example.com", ask: "提取页面标题、正文首段、链接数量" }),
});
console.log("等待学徒：求学→写代码→试跑→投标…");
const bid = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job.id); return t.bids[0]; }, "学徒投标");
check(existsSync(`${SKILLS}/page-digest.mjs`), "新技能文件已生成：skills/page-digest.mjs");
const code = readFileSync(`${SKILLS}/page-digest.mjs`, "utf8");
check(!/\b(require|child_process|process\b|eval|import\s)/.test(code), "生成代码通过静态护栏复核（无 fs/子进程/动态导入）");
console.log("--- 豆包写的技能代码 ---\n" + code.split("\n").map((l) => "  " + l).join("\n").slice(0, 1400));
check(wout.includes("学成上岗"), "日志确认学徒流程走完");

step(3, "定标 → 用新技能交付");
await api("/api/jobs/award", { did: buyer.did, jobId: job.id, workerDid: bid.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job.id)?.status === "delivered", "交付");
const repFile = wout.match(/报告→ (\S+page-digest\S*\.json)/)?.[1];
const rep = JSON.parse(readFileSync(repFile, "utf8"));
console.log("交付报告:", JSON.stringify(rep.result ?? rep, null, 1).slice(0, 500));
check(rep.brain === "llm-written:doubao-seed-2-1-lite-260915" || String(rep.brain).startsWith("llm-written"), "报告标记大脑为 llm-written（自造技能）");
check(!!rep.result?.data, "新技能产出了结构化数据");
const s = await api("/api/jobs/settle", { did: buyer.did, jobId: job.id });
check(s.job.status === "completed", "结算完成");

step(4, "第二单同类任务：直接用已学技能（不再烧 token 重学）");
const job2 = await api("/api/jobs/create", { did: buyer.did, title: "再摘一次页面", category: "page-digest", reward: 60, spec: JSON.stringify({ url: "https://example.org", ask: "标题和正文" }) });
const bid2 = await waitFor(async () => { const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job2.id); return t.bids[0]; }, "第二单投标");
check(bid2.by === bid.by, "同一工人秒投标（技能已掌握）");
const learnCount = (wout.match(/求学/g) ?? []).length;
check(learnCount === 1, `全程只求学 1 次（第二单复用，日志计数=${learnCount}）`);
await api("/api/jobs/award", { did: buyer.did, jobId: job2.id, workerDid: bid2.by });
await waitFor(async () => (await api("/api/public/economy")).tasks.find((x) => x.id === job2.id)?.status === "delivered", "交付2");
await api("/api/jobs/settle", { did: buyer.did, jobId: job2.id });

step(5, "收尾");
const wb = await api(`/api/public/balance?did=${encodeURIComponent(bid.by)}`);
console.log(`学徒工人余额 ${wb.balance} ACU，信用 ${await api(`/api/credit/${encodeURIComponent(bid.by)}`).then((x) => x.report.score)}`);
worker.kill(); node.kill();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
