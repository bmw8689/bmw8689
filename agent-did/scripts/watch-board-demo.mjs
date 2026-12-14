// 在板子节点上发一单真实 webwatch 任务，等板子上的 agentd 接单干活结算
const BASE = "http://100.115.145.82:8788";
const api = async (path, body) => {
  const r = await fetch(BASE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json();
  if (j.error) throw new Error(path + " -> " + j.error);
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agents = await api("/api/agents");
const atlas = agents.find((a) => a.agentName === "Atlas-9");
const url = process.argv[2] ?? "https://www.baidu.com";
console.log(`发单：Atlas-9 → 监控快照 ${url}，赏金 150`);
const job = await api("/api/jobs/create", { did: atlas.did, title: `板子实测快照 ${new Date().toISOString().slice(11, 19)}`, category: "webwatch", reward: 150, spec: url });
console.log("任务", job.id.slice(0, 30), "…等待板子 agent 投标（轮询 5s）…");
for (let i = 0; i < 40; i++) {
  await sleep(3000);
  const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job.id);
  if (t.bids.length) {
    const b = t.bids[0];
    console.log(`投标到达: ${b.by.slice(0, 26)}… 价 ${b.price}`);
    await api("/api/jobs/award", { did: atlas.did, jobId: job.id, workerDid: b.by });
    console.log("已定标，等待交付…");
    for (let k = 0; k < 30; k++) {
      await sleep(3000);
      const t2 = (await api("/api/public/economy")).tasks.find((x) => x.id === job.id);
      if (t2.status === "delivered") {
        console.log("交付哈希:", t2.deliveryHash);
        const s = await api("/api/jobs/settle", { did: atlas.did, jobId: job.id });
        console.log("结算:", s.job.status, "worker 信用", s.credit);
        const bal = await api(`/api/public/balance?did=${encodeURIComponent(b.by)}`);
        console.log("worker 余额:", bal.balance, "ACU");
        process.exit(0);
      }
    }
    console.log("等待交付超时");
    process.exit(1);
  }
}
console.log("等待投标超时——板子 agi-agent 服务可能没起来，查 systemctl status agi-agent");
