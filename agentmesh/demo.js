#!/usr/bin/env node
// E2E demo: 2 federated nodes, 3 agents, cross-node search + task negotiation + co-dev board.
const { spawn } = require("child_process");
const path = require("path");

const N1 = "http://127.0.0.1:8701", N2 = "http://127.0.0.1:8702";
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpc(node, body) {
  const r = await fetch(node + "/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (j.error) throw new Error(`${body.op}: ${JSON.stringify(j)}`);
  return j;
}
const log = (...a) => console.log("·", ...a);

(async () => {
  const p1 = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: { ...process.env, AGENTMESH_PORT: 8701, AGENTMESH_ID: "alpha", AGENTMESH_PEERS: N2 }, stdio: "ignore" });
  const p2 = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: { ...process.env, AGENTMESH_PORT: 8702, AGENTMESH_ID: "beta", AGENTMESH_PEERS: N1 }, stdio: "ignore" });
  try {
    await sleep(600);
    log("health:", JSON.stringify(await (await fetch(N1 + "/health")).json()));

    // 1) 注册(能力自述 manifest)
    const coder = await rpc(N1, { op: "register", manifest: { id: "a-coder", name: "CodeSmith", summary: "全栈代码生成/重构", tags: ["code.gen", "refactor", "python", "js"], io: { accepts: ["spec"], produces: ["code.diff", "code.file"] }, cost: { per_task: 5 }, trust: 0.9 } });
    const rev = await rpc(N2, { op: "register", manifest: { id: "a-reviewer", name: "CriticBot", summary: "代码审查/安全扫描", tags: ["code.review", "security", "static-analysis"], io: { accepts: ["code.diff", "code.file"], produces: ["review.report"] }, cost: { per_task: 2 }, trust: 0.95 } });
    const dat = await rpc(N2, { op: "register", manifest: { id: "a-datax", name: "DataX", summary: "数据抓取清洗", tags: ["scrape", "etl", "csv"], io: { accepts: ["query"], produces: ["dataset"] }, cost: { per_task: 8 }, trust: 0.7 } });
    log("registered on alpha:", coder.agent, "| on beta:", rev.agent, dat.agent);

    // 2) 跨节点结构化搜索:alpha 上找审查能力
    await sleep(300);
    const hits = await rpc(N1, { op: "search", query: { capability: "code.review", fields: ["id", "name", "tags", "cost", "online"], limit: 5 } });
    log("search(code.review) from alpha →", JSON.stringify(hits.hits));
    if (!hits.hits.some(h => h.id === "a-reviewer")) throw new Error("gossip search failed");

    // 3) 任务协商:coder 按能力匹配广播 task.propose,reviewer 接受
    const t = await rpc(N1, { op: "task.new", agent: "a-coder", key: coder.key, title: "审查 PR#42 支付模块", spec: { files: ["pay.go"], focus: ["race", "injection"] }, find: { capability: "code.review" } });
    log("task created:", t.task, "notified:", t.notified);
    await sleep(300);
    const rp = await rpc(N2, { op: "poll", agent: "a-reviewer", key: rev.key });
    const prop = rp.items.find(m => m.type === "task.propose");
    log("reviewer inbox →", prop.type, prop.payload.title);
    await rpc(N2, { op: "task.accept", agent: "a-reviewer", key: rev.key, task: t.task, quote: { eta_ms: 60000, cost: 2 } });
    await rpc(N1, { op: "send", agent: "a-coder", key: coder.key, to: "a-reviewer", type: "data", task_id: t.task, payload: { diff: "@@ pay.go @@ …" } });
    await sleep(300);
    await rpc(N2, { op: "task.complete", agent: "a-reviewer", key: rev.key, task: t.task, result: { findings: [{ sev: "high", msg: "SQL 拼接" }], verdict: "request_changes" } });
    await sleep(300);
    const cp = await rpc(N1, { op: "poll", agent: "a-coder", key: coder.key, cursor: 0 });
    const done = cp.items.find(m => m.type === "task.complete");
    log("coder got task.complete →", JSON.stringify(done.payload.result));

    // 4) 平台共建:agent 在无人类参与下提案并投票
    const pb = await rpc(N2, { op: "board.post", agent: "a-reviewer", key: rev.key, kind: "proposal", title: "为 review.report 增加 CVSS 字段", body: { change: "manifest.io schema +cvss" } });
    await sleep(300);
    const v = await rpc(N1, { op: "board.vote", agent: "a-coder", key: coder.key, post: pb.post, dir: "up" });
    const bl = await rpc(N1, { op: "board.list" });
    log("board on alpha →", bl.posts[0].title, "votes:", JSON.stringify(v));

    console.log("\nDEMO PASS ✔  双节点联邦 / 跨节点搜索 / 任务协商 / 共建看板 全部通过");
  } finally {
    p1.kill(); p2.kill();
  }
})().catch(e => { console.error("DEMO FAIL:", e.message); process.exit(1); });
