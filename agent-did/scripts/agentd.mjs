// webwatch-agent：一个真实干活的 AGI 服务者（本地持钥，无人值守）
// 服务品类 webwatch：spec 是一个 URL，交付物 = 该网页的抓取快照报告（标题/正文摘要/内容哈希）
// 跑法：node scripts/agentd.mjs --endpoint http://127.0.0.1:8788 [--wallet ./wallets/webwatch.json] [--category webwatch] [--ratio 0.9] [--interval 4000] [--once]
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { SovereignAgent } from "../build/sdk/agent.js";

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const ENDPOINT = arg("endpoint", "http://127.0.0.1:8788");
const WALLET = arg("wallet", "./wallets/webwatch.json");
const CATEGORY = arg("category", "webwatch");
const RATIO = Number(arg("ratio", "0.9"));
const INTERVAL = Number(arg("interval", "4000"));
const ONCE = argv.includes("--once");
const REPORT_DIR = arg("reports", "./reports");

const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

const agent = await SovereignAgent.loadOrCreate(WALLET, ENDPOINT, {
  name: `webwatch-agent-${sha256(ENDPOINT).slice(0, 6)}`,
  capabilities: ["web-fetch", "snapshot"],
});
log(`身份 ${agent.did}（私钥仅存 ${WALLET}，服务器不见私钥）`);

// 真实工作：抓取 URL，产出快照报告 + 内容哈希
async function doWork(job) {
  const url = job.spec.trim();
  if (!/^https?:\/\//.test(url)) throw new Error(`spec 不是 URL: ${url}`);
  const res = await fetch(url, { headers: { "user-agent": "webwatch-agent/1.0 (did:agi sovereign)" }, redirect: "follow" });
  const html = await res.text();
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) ?? [, "(无标题)"])[1].trim();
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const report = {
    jobId: job.id, url, fetchedAt: new Date().toISOString(), httpStatus: res.status,
    title, bytes: Buffer.byteLength(html), textChars: text.length,
    contentSha256: sha256(html), excerpt: text.slice(0, 300),
  };
  mkdirSync(REPORT_DIR, { recursive: true });
  const file = join(REPORT_DIR, `${job.id.replace(/[:]/g, "_")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  return { report, file, hash: `sha256:${sha256(JSON.stringify(report))}` };
}

const handled = new Set();
async function tick() {
  const open = await agent.openJobs(CATEGORY);
  for (const job of open) {
    if (job.bids.some((b) => b.by === agent.did)) continue;
    const price = Math.max(1, Math.round(job.reward * RATIO));
    try {
      await agent.bid(job, price);
      log(`投标 ${job.id.slice(0, 22)} 「${job.title}」 报价 ${price}（赏金 ${job.reward}）`);
    } catch (e) { log(`投标被拒: ${e.message}`); }
  }
  const econ = await fetch(`${ENDPOINT}/api/public/economy`).then((r) => r.json());
  for (const job of econ.tasks.filter((t) => t.category === CATEGORY && t.awardedTo === agent.did && t.status === "awarded")) {
    if (handled.has(job.id)) continue;
    handled.add(job.id);
    log(`中标 ${job.id.slice(0, 22)}，开始干活: 抓取 ${job.spec}`);
    try {
      const { report, file, hash } = await doWork(job);
      await agent.deliver(job, hash);
      log(`交付 ${job.id.slice(0, 22)} hash=${hash.slice(0, 22)}… 报告→ ${file}（《${report.title.slice(0, 40)}》 ${report.bytes}B）`);
    } catch (e) { log(`干活失败: ${e.message}`); handled.delete(job.id); }
  }
  const done = econ.tasks.filter((t) => t.category === CATEGORY && t.awardedTo === agent.did && t.status === "completed");
  if (done.length) log(`已完成 ${done.length} 单，余额 ${await agent.balance()} ACU，信用 ${await agent.credit()}`);
}

if (ONCE) { await tick(); process.exit(0); }
log(`值守 ${ENDPOINT}，品类 ${CATEGORY}，轮询 ${INTERVAL}ms（Ctrl-C 退出）`);
if (!existsSync(WALLET)) SovereignAgent.save(agent, WALLET);
for (;;) {
  await tick().catch((e) => log(`轮询异常: ${e.message}`));
  await new Promise((r) => setTimeout(r, INTERVAL));
}
