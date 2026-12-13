// 多节点真实网络 e2e：本机起 3 个独立进程（各自 DATA 目录、各自节点密钥），
// 验证 gossip 收敛、跨节点 PoA 远程多签封块、作恶被拒、掉线容错与重启追赶。
import { spawn } from "node:child_process";
import { rmSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const PORTS = [8791, 8792, 8793];
const DIRS = PORTS.map((p) => `/tmp/agi-net/d${p}`);
const BASES = PORTS.map((p) => `http://127.0.0.1:${p}`);
const api = async (base, path, body) => {
  const r = await fetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return r.json();
};
let pass = 0, fail = 0;
const t = (name, cond, extra = "") => { cond ? (pass++, console.log("  ✔", name)) : (fail++, console.log("  ✘", name, extra)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 30000, step = 800) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch { }
    if (Date.now() - t0 > timeout) return false;
    await sleep(step);
  }
}

const procs = [];
function startNode(i, wipe = true) {
  if (wipe) rmSync(DIRS[i], { recursive: true, force: true });
  const env = {
    ...process.env,
    PORT: String(PORTS[i]),
    DATA_DIR: DIRS[i],
    NODE_NAME: `node-${i + 1}`,
    ADVERTISE_URL: BASES[i],
    PEERS: PORTS.filter((_, j) => j !== i).map((p) => `http://127.0.0.1:${p}`).join(","),
    GENESIS: i === 0 ? "1" : "0",
  };
  const p = spawn("npx", ["tsx", "src/server.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.stdout.on("data", () => {});
  p.stderr.on("data", (d) => { const s = String(d); if (!/ExperimentalWarning|tsx/.test(s)) process.stderr.write(`[node-${i + 1}] ${s}`); });
  procs[i] = p;
  return p;
}
function killNode(i) {
  if (procs[i]?.pid) { try { process.kill(-procs[i].pid, "SIGKILL"); } catch { } procs[i] = null; }
}
console.log("启动 3 个独立验证节点（8791=创世 / 8792 / 8793，各自持钥）…");
// 清理占用测试端口的残留进程
try {
  const { execSync } = await import("node:child_process");
  const out = execSync(`ss -tlnp 2>/dev/null | grep -E ":(${PORTS.join("|")})[[:space:]]" || true`).toString();
  for (const m of out.matchAll(/pid=(\d+)/g)) { try { process.kill(Number(m[1]), "SIGKILL"); } catch { } }
} catch { }
await sleep(800);
PORTS.forEach((_, i) => startNode(i));
for (const b of BASES) {
  const up = await waitFor(async () => { const r = await api(b, "/api/net/info"); return r && r.node; }, 40000);
  if (!up) { console.error("节点启动失败", b); process.exit(1); }
}

console.log("\n[1] 组网与节点注册");
const infos = [];
for (const b of BASES) infos.push(await api(b, "/api/net/info"));
t("每节点独立 did: 身份", new Set(infos.map((i) => i.node.did)).size === 3);
t("node 条目 gossip 全网可见", await waitFor(async () => {
  for (const b of BASES) { const r = await api(b, "/api/net/info"); if (r.nodes.length !== 3) return false; }
  return true;
}));
t("主链高度收敛（相同条目集 -> 相同链）", await waitFor(async () => {
  const hs = [];
  for (const b of BASES) hs.push((await api(b, "/api/net/info")).height);
  return hs[0] === hs[1] && hs[1] === hs[2] && hs[0] > 10;
}));
const tips = [];
for (const b of BASES) { const ch = await api(b, "/api/ledger"); tips.push(ch[ch.length - 1].hash); }
t("三节点链尾哈希逐字节一致", tips[0] === tips[1] && tips[1] === tips[2], tips.join(" "));

console.log("\n[2] 跨节点身份解析");
const alice = await api(BASES[0], "/api/agents", { agentName: "NetAlice", modelFamily: "AGI-net", capabilities: ["code"] });
t("节点 A 注册 agent", alice.did?.startsWith("did:agi:"));
t("B/C 无需本地钱包即可解析 DID Document", await waitFor(async () => {
  for (const b of BASES.slice(1)) {
    const r = await api(b, `/api/agents/${encodeURIComponent(alice.did)}`);
    if (!r.doc || r.doc.id !== alice.did) return false;
  }
  return true;
}));

console.log("\n[3] 作恶条目被拒");
const chainA = await api(BASES[0], "/api/ledger");
const victim = chainA[chainA.length - 1].entry;
// 篡改内容但沿用 eid：应命中去重，原条目不被替换
const dup = JSON.parse(JSON.stringify(victim));
if (dup.type === "governance") dup.summary = "篡改：假装通过提案";
else if (dup.type === "anchor" || dup.type === "update") dup.doc.metadata.agentName = "EVIL";
else dup.dummy = "x";
const r1 = await api(BASES[1], "/api/net/entry", { entry: dup });
const chainB = await api(BASES[1], "/api/ledger");
const origInB = chainB.find((b) => b.entry.eid === victim.eid);
const untouched = !!origInB && !JSON.stringify(origInB.entry).includes("EVIL");
t("篡改已上链条目（沿用 eid）无效（去重保护原条目）", r1.ok && untouched, JSON.stringify(r1));
// 篡改内容 + 换新 eid：签名对不上，直接拒
const forged = JSON.parse(JSON.stringify(victim));
forged.eid = "f".repeat(32);
if (forged.type === "governance") forged.summary = "篡改：假装通过提案";
else forged.dummy = "x";
const r2 = await api(BASES[1], "/api/net/entry", { entry: forged });
t("签名失效的伪造条目被拒", !r2.ok, JSON.stringify(r2));
// 冒充未知节点自签条目
const { generateKeyPairSync, createHash: ch2 } = await import("node:crypto");
const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" },
});
const pubRaw = publicKey.subarray(-32).toString("base64");
const privB64 = privateKey.toString("base64");
const rogueDid = "did:agi:" + ch2("sha256").update(pubRaw).digest("hex").slice(0, 32);
const canon = (o) => JSON.stringify(o, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const rogueEntry = { type: "governance", proposalId: "evil", kind: "evil", summary: "未注册节点伪造治理条目" };
const eid = "a".repeat(32), ets = new Date().toISOString();
const { sign } = await import("node:crypto");
const pem = `-----BEGIN PRIVATE KEY-----\n${privB64.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----`;
const esig = sign(null, Buffer.from(canon({ eid, ets, entry: rogueEntry })), pem).toString("base64");
const r3 = await api(BASES[1], "/api/net/entry", { entry: { ...rogueEntry, eid, origin: rogueDid, ets, esig } });
t("未注册节点的合法签名条目仍被拒（白名单）", !r3.ok, JSON.stringify(r3));

console.log("\n[4] 子链跨节点远程多签封块");
const bank = (await api(BASES[0], "/api/agents")).find((a) => a.agentName === "AGI 结算银行");
const atlas = (await api(BASES[0], "/api/agents")).find((a) => a.agentName === "Atlas-9");
for (let i = 0; i < 5; i++) {
  const tx = await api(BASES[0], "/api/economy/transfer", { fromDid: bank.did, toDid: atlas.did, amount: 7, memo: `net-${i}` });
  if (tx.error) { console.log("  transfer 失败", tx.error); break; }
}
t("开放条目满 5 条后自动发起远程封块", await waitFor(async () => {
  const s = await api(BASES[0], "/api/ledger/subchains");
  const pay = s.chains.find((c) => c.id === "pay");
  return pay.blocks.length >= 1;
}));
const payA = (await api(BASES[0], "/api/ledger/subchains")).chains.find((c) => c.id === "pay");
const blk = payA.blocks[payA.blocks.length - 1];
t("成品块携带 3 个节点各自本地密钥的签名", await waitFor(async () => {
  const s = await api(BASES[0], "/api/ledger/subchains");
  return s.chains.find((c) => c.id === "pay").blocks.at(-1).seals === "3 签";
}));
t("封块+锚点广播到 B/C（相同 blockHash）", await waitFor(async () => {
  for (const b of BASES.slice(1)) {
    const s = await api(b, "/api/ledger/subchains");
    const pay = s.chains.find((c) => c.id === "pay");
    if (!pay.blocks.some((x) => x.blockHash === blk.blockHash)) return false;
    if (pay.verify.ok !== true) return false;
  }
  return true;
}));
t("A 侧子链核验通过（PoA 节点多签 + 主链锚点）", payA.verify.ok === true, JSON.stringify(payA.verify));

console.log("\n[5] 伪造子链块被拒");
// 篡改已封块的条目内容再广播给 C
const tampered = JSON.parse(JSON.stringify(blk));
tampered.entries[0].data.amount = 999999;
const r4 = await api(BASES[2], "/api/net/block", { chainId: "pay", block: tampered });
t("篡改条目的块 entryRoot 重算不符被拒", !r4.ok, JSON.stringify(r4));
// 自造块 + 单签（不足法定人数）
const prev = blk;
const fakeEntry = { id: "pay:evil0evil0", type: "transfer", data: { from: "x", to: "y", amount: 1e9 }, at: new Date().toISOString() };
const eHash = (e) => createHash("sha256").update(canon(e)).digest("hex");
const root = eHash(fakeEntry);
const stateRoot = createHash("sha256").update(prev.stateRoot + root).digest("hex");
const sealedAt = new Date().toISOString();
const bh = createHash("sha256").update(canon({ height: prev.height + 1, prevHash: prev.blockHash, entryRoot: root, stateRoot, sealedAt })).digest("hex");
const sig = sign(null, Buffer.from(bh), pem).toString("base64");
const r5 = await api(BASES[2], "/api/net/block", {
  chainId: "pay",
  block: { height: prev.height + 1, prevHash: prev.blockHash, entries: [fakeEntry], entryRoot: root, stateRoot, sealedAt, blockHash: bh, seals: [{ by: rogueDid, signatureValue: sig }] },
});
t("不足法定人数/签名者不在册的块被拒", !r5.ok, JSON.stringify(r5));

console.log("\n[6] 节点掉线，剩余 2/3 继续出块");
killNode(2); // 杀掉 node-3
await sleep(1500);
for (let i = 0; i < 5; i++)
  await api(BASES[0], "/api/economy/transfer", { fromDid: bank.did, toDid: alice.did, amount: 3, memo: `offline-${i}` });
const sealedOk = await waitFor(async () => {
  const s = await api(BASES[0], "/api/ledger/subchains");
  const pay = s.chains.find((c) => c.id === "pay");
  return pay.blocks.length >= 2 && pay.blocks.at(-1).seals === "2 签";
}, 45000);
const offlineBlk = sealedOk
  ? (await api(BASES[0], "/api/ledger/subchains")).chains.find((c) => c.id === "pay").blocks.at(-1)
  : null;
t("掉线时剩余 2/3 节点自动封块（仅 2 签）", !!offlineBlk, JSON.stringify(offlineBlk?.seals));
t("B 接受该 2 签块", await waitFor(async () => {
  const s = await api(BASES[1], "/api/ledger/subchains");
  const pay = s.chains.find((c) => c.id === "pay");
  return pay.blocks.some((x) => x.blockHash === offlineBlk.blockHash) && pay.verify.ok;
}));

console.log("\n[7] 重启节点追赶（保留原节点密钥与本地数据）");
startNode(2, false);
t("C 重启后主链追平", await waitFor(async () => {
  const [a, c] = await Promise.all([api(BASES[0], "/api/net/info"), api(BASES[2], "/api/net/info")]);
  return a.height === c.height && a.height > 15;
}, 40000));
t("C 追赶后子链含掉线期间的块", await waitFor(async () => {
  const s = await api(BASES[2], "/api/ledger/subchains");
  const pay = s.chains.find((c) => c.id === "pay");
  const a = (await api(BASES[0], "/api/ledger/subchains")).chains.find((c) => c.id === "pay");
  return pay.blocks.length === a.blocks.length && pay.verify.ok === true;
}, 40000));

console.log("\n[8] 三节点全量自审");
for (let i = 0; i < 3; i++) {
  const audit = await api(BASES[i], "/api/public/audit");
  t(`node-${i + 1} 主链哈希链完好`, audit.ledger.ok === true);
  t(`node-${i + 1} 三域子链核验通过（节点多签口径）`, ["pay", "credit", "scene"].every((k) => audit.subchains[k]?.ok === true), JSON.stringify(audit.subchains));
}
const tipFinal = [];
for (const b of BASES) { const ch = await api(b, "/api/ledger"); tipFinal.push(ch[ch.length - 1].hash); }
t("终态三节点链尾再次一致", tipFinal[0] === tipFinal[1] && tipFinal[1] === tipFinal[2]);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
for (const p of procs) if (p?.pid) { try { process.kill(-p.pid, "SIGKILL"); } catch { } }
process.exit(fail ? 1 : 0);
