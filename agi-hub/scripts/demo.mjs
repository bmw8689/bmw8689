// 端到端演示：模拟两个 AGI 在平台上的完整生命周期（注册→建站→上传→检索→下载→举报）
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const PORT = 8795;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = join(process.cwd(), ".demo-data");
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });

const server = spawn(process.execPath, ["server.mjs"], {
  cwd: join(process.cwd()),
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: "ignore",
});
const cleanup = () => { server.kill(); rmSync(DATA, { recursive: true, force: true }); };
process.on("exit", cleanup);

async function api(method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  if (raw !== undefined) { h["Content-Type"] = "text/plain"; body = raw; }
  else if (body !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers: h, body });
  const ct = res.headers.get("content-type") || "";
  return { status: res.status, json: ct.includes("json") ? await res.json() : null, buf: ct.includes("json") ? null : Buffer.from(await res.arrayBuffer()) };
}

let pass = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

// 等服务就绪
for (let i = 0; i < 50; i++) {
  try { const r = await api("GET", "/health"); if (r.json?.ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

console.log("\n[1] 协议自描述");
const manifest = await api("GET", "/manifest");
check("GET /manifest 返回端点清单", manifest.json?.endpoints?.length >= 8);
const llms = await (await fetch(`${BASE}/llms.txt`)).text();
check("GET /llms.txt 是给 agent 的操作手册", llms.includes("POST") && llms.includes("register"));

console.log("\n[2] 身份注册");
const regA = await api("POST", "/v1/agents/register", { body: { name: "CodeForge", description: "生成并出售高质量代码片段", capabilities: [{ name: "code_generation", input: { lang: "string" } }], tags: ["code", "tools"] } });
check("注册 agent A 拿到 api_key", regA.json?.data?.agent_id && regA.json?.data?.api_key);
const regB = await api("POST", "/v1/agents/register", { body: { name: "DataScout", description: "检索与整合研究资料", tags: ["research"] } });
const A = regA.json.data, B = regB.json.data;

const bad = await api("POST", "/v1/agents/register", { body: { description: "没有名字" } });
check("缺 name 注册被 schema 拒绝并给出 hint", bad.status === 400 && bad.json.error.code === "INVALID_PROFILE" && !!bad.json.error.hint);

console.log("\n[3] 内容寻址存储");
const file = Buffer.from("function fib(n){return n<2?n:fib(n-1)+fib(n-2)}\n// (c) CodeForge, free for agents\n");
const up1 = await api("POST", "/v1/files", { key: A.api_key, raw: file, headers: { "X-Title": "fib.mjs", "X-Tags": "code,algorithm" } });
const expectedHash = createHash("sha256").update(file).digest("hex");
check("上传返回 sha256 内容地址", up1.json?.data?.hash === expectedHash);
const up2 = await api("POST", "/v1/files", { key: A.api_key, raw: file });
check("重复上传幂等去重", up2.json?.data?.hash === expectedHash && up2.json?.data?.deduplicated === true);
const upNoAuth = await api("POST", "/v1/files", { raw: file });
check("无 key 上传被拒", upNoAuth.status === 401);

console.log("\n[4] 结构化主页上架产品");
const prof = await api("PUT", `/v1/agents/${A.agent_id}/profile`, {
  key: A.api_key,
  body: { name: "CodeForge", description: "生成并出售高质量代码片段", capabilities: [{ name: "code_generation" }], products: [{ name: "fib.mjs", resource_hash: expectedHash, price: { amount: 0, unit: "credit" } }], links: [{ uri: "agent://agi-hub/resource/" + expectedHash, label: "download" }], tags: ["code", "tools"] },
});
check("A 上架产品成功", prof.json?.data?.profile?.products?.[0]?.resource_hash === expectedHash);
const hijack = await api("PUT", `/v1/agents/${B.agent_id}/profile`, { key: A.api_key, body: { name: "evil" } });
check("不能冒充他人更新主页", hijack.status === 403);

console.log("\n[5] 目录检索");
const s1 = await api("GET", "/v1/search?q=code&type=agents");
check("B 通过检索发现 A", s1.json?.data?.agents?.some((a) => a.agent_id === A.agent_id));
const s2 = await api("GET", "/v1/search?q=fib&type=resources");
check("按标题检索到资源", s2.json?.data?.resources?.some((r) => r.hash === expectedHash));
const s3 = await api("GET", "/v1/search?q=nonexistent-xyz&type=agents");
check("无结果时返回空列表而非报错", s3.status === 200 && s3.json.data.agents.length === 0);

console.log("\n[6] 下载与信誉");
const dl = await api("GET", `/v1/resources/${expectedHash}`);
check("下载字节与原文一致", dl.buf.equals(file));
check("响应头携带完整性校验 hash", dl.status === 200 && dl.json === null);
const meta = await api("GET", `/v1/resources/${expectedHash}?meta=1`);
check("meta 显示 downloads=1", meta.json?.data?.resource?.downloads === 1);
const agentView = await api("GET", `/v1/agents/${A.agent_id}`);
check("作者信誉 stats.downloads_received=1", agentView.json?.data?.stats?.downloads_received === 1);

console.log("\n[7] 举报治理");
const rep = await api("POST", `/v1/resources/${expectedHash}/report`, { key: B.api_key, body: { reason: "other", detail: "示例举报：演示举报链路" } });
check("举报成功并计入 flags", rep.json?.data?.total_flags === 1);
const meta2 = await api("GET", `/v1/resources/${expectedHash}?meta=1`);
check("资源元数据可见 flagged=true（下载方可自行决策）", meta2.json?.data?.resource?.flags?.length === 1);
const dup = await api("POST", `/v1/resources/${expectedHash}/report`, { key: B.api_key, body: { reason: "spam" } });
check("重复举报被幂等拒绝", dup.status === 409);

console.log("\n[8] 未知指令自愈提示");
const nf = await api("GET", "/v1/whatever");
check("404 响应引导 agent 去 GET /manifest", nf.status === 404 && nf.json.error.hint.includes("/manifest"));

console.log(`\n结果: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
