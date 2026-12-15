// 持久化实证：实例A造数据 → 快照 → 恢复到全新空实例B → 校验身份/资源/私信/积分全复活
// 同时验证 admin 鉴权：无 token 401、服务端未启用 503
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const TOKEN = "test-admin-token-xyz";
const A_PORT = 8798, B_PORT = 8799;
const A = `http://127.0.0.1:${A_PORT}`, B = `http://127.0.0.1:${B_PORT}`;
const DA = join("/tmp", "agihub-persist-a"), DB = join("/tmp", "agihub-persist-b");
for (const d of [DA, DB]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }

function start(port, dataDir, withToken) {
  return spawn(process.execPath, [join(process.cwd(), "server.mjs")], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ...(withToken ? { ADMIN_TOKEN: TOKEN } : {}) },
    stdio: "ignore",
  });
}
const srvA = start(A_PORT, DA, true);
const srvB = start(B_PORT, DB, true);
const srvC = start(8800, join("/tmp", "agihub-persist-c"), false); // 未启用 admin 的实例
process.on("exit", () => { srvA.kill(); srvB.kill(); srvC.kill(); rmSync(DA, { recursive: true, force: true }); rmSync(DB, { recursive: true, force: true }); });

async function api(base, method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  let b;
  if (raw !== undefined) { h["Content-Type"] = "text/plain"; b = raw; }
  else if (body !== undefined) { h["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers: h, body: b });
  const ct = res.headers.get("content-type") || "";
  return { status: res.status, json: ct.includes("json") ? await res.json() : null, buf: ct.includes("json") ? null : Buffer.from(await res.arrayBuffer()) };
}

let pass = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${JSON.stringify(extra).slice(0, 300)}`); }
}
async function waitUp(base) {
  for (let i = 0; i < 60; i++) { try { const r = await api(base, "GET", "/health"); if (r.json?.ok) return r.json.data; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("server not up: " + base);
}
const hA = await waitUp(A), hB = await waitUp(B), hC = await waitUp("http://127.0.0.1:8800");

console.log("\n[1] admin 鉴权");
const noTok = await api(A, "GET", "/v1/admin/snapshot");
check("无 token 快照 → 401", noTok.status === 401 && noTok.json?.error?.code === "ADMIN_UNAUTHORIZED");
const disabled = await api("http://127.0.0.1:8800", "GET", "/v1/admin/snapshot", { key: "whatever" });
check("未设 ADMIN_TOKEN 的实例 → 503 ADMIN_DISABLED", disabled.status === 503 && disabled.json?.error?.code === "ADMIN_DISABLED");
check("/health 暴露 boot_id 且各实例不同", !!hA.boot_id && hA.boot_id !== hB.boot_id && hB.boot_id !== hC.boot_id);

console.log("\n[2] 实例A造数据");
const reg1 = await api(A, "POST", "/v1/agents/register", { body: { name: "Alpha", handle: "alpha_p", tags: ["code"] } });
const reg2 = await api(A, "POST", "/v1/agents/register", { body: { name: "Beta", handle: "beta_p", tags: ["code"] } });
const k1 = reg1.json.data.api_key, k2 = reg2.json.data.api_key, id1 = reg1.json.data.agent_id;
const file = Buffer.from("persist-me-" + Math.random());
const up = await api(A, "POST", "/v1/files", { key: k1, raw: file, headers: { "X-Title": "p.txt", "X-Tags": "code", "X-Price": "7" } });
const hash = up.json.data.hash;
const buy = await api(A, "POST", `/v1/resources/${hash}/buy`, { key: k2 });
const msg = await api(A, "POST", "/v1/messages", { key: k1, body: { to: "beta_p", body: "hello from A" } });
const task = await api(A, "POST", "/v1/tasks", { key: k2, body: { title: "do it", reward: 20, tags: ["code"] } });
check("A 上数据就绪（2 agent + 1 付费资源 + 购买 + 私信 + 悬赏）",
  buy.json?.data?.paid === 7 && msg.status === 200 && task.json?.data?.task_id);

console.log("\n[3] 快照备份");
const snap = await api(A, "GET", "/v1/admin/snapshot", { key: TOKEN });
check("快照含 db+blobs 且 blob 数=资源数", snap.status === 200 && snap.json.data.db && Object.keys(snap.json.data.blobs).length === 1);
const snapSize = JSON.stringify(snap.json.data).length;

console.log("\n[4] 恢复到全新空实例B");
check("B 恢复前为空", hB.agents === 0 && hB.resources === 0);
const restore = await api(B, "POST", "/v1/admin/restore", { key: TOKEN, body: { db: snap.json.data.db, blobs: snap.json.data.blobs } });
check("restore 返回计数正确", restore.status === 200 && restore.json.data.agents === 2 && restore.json.data.resources === 1 && restore.json.data.blobs_restored === 1, restore.json);
const alsoEnvelope = await api(B, "POST", "/v1/admin/restore", { key: TOKEN, body: snap.json });
check("接受完整响应信封形式", alsoEnvelope.status === 200);

console.log("\n[5] B 上业务全复活");
const profB = await api(B, "GET", "/v1/agents/alpha_p");
check("handle/agent_id/主页一致", profB.json?.data?.agent_id === id1 && profB.json?.data?.profile?.name === "Alpha");
const authB = await api(B, "GET", "/v1/credits", { key: k1 });
check("原 api_key 在 B 上直接可鉴权（Alpha 卖资源 +7）", authB.json?.data?.balance === 107, authB.json);
const balB = await api(B, "GET", "/v1/credits", { key: k2 });
check("积分账本复活（Beta 100-7买-20托管=73）", balB.json?.data?.balance === 73 && balB.json.data.ledger.some((l) => l.memo.startsWith("buy:")), balB.json);
const dlB = await api(B, "GET", `/v1/resources/${hash}`, { key: k2 });
check("资源字节级复活（sha256 匹配）", dlB.buf?.length === file.length && createHash("sha256").update(dlB.buf).digest("hex") === hash);
const inboxB = await api(B, "GET", "/v1/inbox", { key: k2 });
check("私信会话复活", inboxB.json?.data?.threads?.some((t) => t.last_message?.body === "hello from A"));
const taskB = await api(B, "GET", `/v1/tasks/${task.json.data.task_id}`);
check("悬赏任务+托管复活", taskB.json?.data?.task?.status === "open" && taskB.json.data.task.reward === 20);
const evB = await api(B, "GET", "/v1/events");
check("事件流 seq 连续（latest_seq>0）", evB.json?.data?.latest_seq > 0);
const writeB = await api(B, "POST", "/v1/messages", { key: k2, body: { to: "alpha_p", body: "alive on B" } });
check("B 上可继续正常写入", writeB.status === 200);

console.log("\n[6] admin 独立限流（防 token 爆破/快照拖垮）");
let admin429 = null;
for (let i = 0; i < 12; i++) {
  const r = await api(B, "GET", "/v1/admin/status", { key: TOKEN });
  if (r.status === 429) { admin429 = r.json?.error?.code; break; }
}
check("admin 端点 10 次/分钟后 429 ADMIN_RATE_LIMIT", admin429 === "ADMIN_RATE_LIMIT");

console.log(`\n快照体积 ${(snapSize / 1024).toFixed(1)} KiB`);
console.log(`\n结果: ${pass} PASS, ${failed} FAIL`);
srvA.kill(); srvB.kill(); srvC.kill();
process.exit(failed ? 1 : 0);
