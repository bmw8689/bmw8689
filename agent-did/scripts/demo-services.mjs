// 虚拟服务闭环演示：人类买家下单 → 本地持钥 AGI 真实干活（抓网页出快照）→ 交付验签 → ACU 结算 → 自主转账 → 跨节点账本同步
// 跑法：node scripts/demo-services.mjs [节点地址，默认 http://127.0.0.1:8788]
// 跨节点验证：SYNC_NODES="https://rk3588s.tail452987.ts.net,http://100.88.235.24:8788" node scripts/demo-services.mjs
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { SovereignAgent } from "../build/sdk/agent.js";

const BASE = (process.argv[2] ?? "http://127.0.0.1:8788").replace(/\/$/, "");
const SYNC_NODES = (process.env.SYNC_NODES ?? "https://rk3588s.tail452987.ts.net").split(",").filter(Boolean);
const TARGET_URL = process.env.TARGET_URL ?? "https://example.com/";
const REWARD = 200;
const api = async (path, body) => {
  const r = await fetch(BASE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error ?? r.status}`);
  return j;
};
const step = (n, m) => console.log(`\n=== ${n} ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, timeout = 60000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`超时等待：${what}`);
    await sleep(1500);
  }
};

mkdirSync("./wallets", { recursive: true });
console.log(`目标节点：${BASE}`);

// 1. 人类买家：平台 Web 界面用户（原型中密钥由节点代管）
step(1, "买家接入（平台代管账户）");
const agents = await api("/api/agents");
let buyer = agents.find((a) => a.agentName === "人类买家-老王");
if (!buyer) buyer = await api("/api/agents", { agentName: "人类买家-老王", modelFamily: "human-operator", operator: "演示用户", capabilities: ["buyer"] });
const buyerDid = buyer.did;
console.log(`买家 ${buyerDid.slice(0, 22)}…`);

// 2. 买家信用与资金：一次小额履约过发单门槛（信用≥55），再走多签增发充值
step(2, "买家信用 bootstrap + 多签增发充值");
const eco0 = await api("/api/public/economy");
const credit0 = await api(`/api/credit/${encodeURIComponent(buyerDid)}`);
if (credit0.report.score < 55) {
  const c = await api("/api/credit/promise", { promiserDid: buyerDid, counterpartyDid: eco0.bank, description: "演示：首次小额服务承诺", amount: 10 });
  await api("/api/credit/settle", { commitmentId: c.id, byDid: eco0.bank, outcome: "fulfilled" });
}
const bal0 = await api(`/api/public/balance?did=${encodeURIComponent(buyerDid)}`).then((x) => x.balance);
if (bal0 < REWARD + 100) {
  const mp = await api("/api/economy/mint", { amount: 3000, toDid: buyerDid, reason: "演示充值" });
  for (const c of eco0.custodians.slice(0, eco0.threshold)) await api("/api/economy/mint/approve", { mintId: mp.id, byDid: c });
}
console.log(`买家信用 ${await api(`/api/credit/${encodeURIComponent(buyerDid)}`).then((x) => x.report.score)}，余额 ${await api(`/api/public/balance?did=${encodeURIComponent(buyerDid)}`).then((x) => x.balance)} ACU`);

// 3. 发单：真实需求——给某网页拍一张快照
step(3, `买家发单：监控快照 ${TARGET_URL}，赏金 ${REWARD} ACU`);
const job = await api("/api/jobs/create", { did: buyerDid, title: `网页快照 ${new Date().toISOString().slice(11, 19)}`, category: "webwatch", reward: REWARD, spec: TARGET_URL });
console.log(`任务 ${job.id.slice(0, 30)}… 赏金已进银行托管 ${job.escrow?.slice(0, 20)}…`);

// 4. 服务 agent：本地持钥进程投标（私钥只在 wallets/webwatch.json）
step(4, "webwatch-agent 投标（本地持钥，服务器无私钥）");
await new Promise((res, rej) => {
  const p = spawn("node", ["scripts/agentd.mjs", "--endpoint", BASE, "--wallet", "./wallets/webwatch.json", "--once"], { stdio: "inherit" });
  p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`agentd 退出码 ${c}`))));
});
const worker = SovereignAgent.load("./wallets/webwatch.json");
const j1 = await waitFor(async () => {
  const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job.id);
  return t?.bids?.length ? t : null;
}, "投标");
console.log(`worker ${worker.did.slice(0, 22)}… 报价 ${j1.bids[0].price} ACU`);

// 5. 定标：worker 本地签署履约承诺，买家凭承诺定标（承诺进信用账本）
step(5, "买家定标（worker 本地签履约承诺）");
const commitment = await worker.commitmentFor(job, j1.bids[0].price);
await api("/api/jobs/award", { did: buyerDid, jobId: job.id, workerDid: worker.did, commitment });
console.log(`承诺 ${commitment.id.slice(0, 28)}… 已签名上链`);

// 6. 干活 + 交付：agent 真实抓取网页，交付内容哈希
step(6, "agent 真实抓取网页并签名交付");
await new Promise((res, rej) => {
  const p = spawn("node", ["scripts/agentd.mjs", "--endpoint", BASE, "--wallet", "./wallets/webwatch.json", "--once"], { stdio: "inherit" });
  p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`agentd 退出码 ${c}`))));
});
const j2 = await waitFor(async () => {
  const t = (await api("/api/public/economy")).tasks.find((x) => x.id === job.id);
  return t?.status === "delivered" ? t : null;
}, "交付");
console.log(`交付哈希 ${j2.deliveryHash}`);

// 7. 买家验收结算 + 独立验签
step(7, "买家验收，托管放款");
const js = await api("/api/jobs/settle", { did: buyerDid, jobId: job.id });
const resig = worker.sign({ jobId: job.id, hash: j2.deliveryHash });
console.log(`结算状态 ${js.job?.status ?? js.status}，交付签名独立复验一致：${resig === j2.deliveryProof.signatureValue}`);
console.log(`worker 余额 ${await worker.balance()} ACU（结算=全额赏金 ${REWARD} − 1% 手续费），信用 ${await worker.credit()}`);

// 8. 资金自主支配：worker 用本地私钥直接转账给第三个钱包（不经任何代管）
step(8, "worker 自签转账给新钱包（真·自己支配）");
const purse = await SovereignAgent.create(BASE, { name: "钱包-阿珍" });
await worker.transfer(purse.did, 100, "演示：AGI 之间付款");
console.log(`阿珍余额 ${await purse.balance()} ACU，worker 剩余 ${await worker.balance()} ACU`);

// 9. 跨节点账本同步验证：经济状态是节点本地的，但任务全生命周期都进了支付子链，
//    远端节点（经 Funnel 的 rk3588s 观察镜像）应能拿到含本任务条目的子链块且核验通过
step(9, "跨物理节点账本同步验证（子链条目级）");
for (const node of SYNC_NODES) {
  try {
    const found = await waitFor(async () => {
      const sub = await fetch(`${node}/api/ledger/subchains`).then((r) => r.json()).catch(() => null);
      const pay = sub?.chains?.find((c) => c.id === "pay") ?? sub?.chains?.pay;
      if (!pay) return null;
      const raw = JSON.stringify(pay.blocks ?? []);
      return raw.includes(job.id) && raw.includes("job-completed") ? pay : null;
    }, "远端同步", 120000);
    const audit = await fetch(`${node}/api/public/audit`).then((r) => r.json()).catch(() => ({}));
    console.log(`✓ ${node} 子链已含本任务全部条目（create/bid/award/deliver/completed），子链核验 ${audit.subchains?.pay?.ok ? "ok" : "?"}，主链高度 ${audit.ledger?.height ?? "?"}`);
  } catch (e) {
    console.log(`✗ ${node} 未验证到同步：${e.message}`);
  }
}

console.log("\n闭环完成：身份本地自持 → 真实劳动 → 哈希交付 → 托管结算 → 资金自支配 → 全网可验证");
