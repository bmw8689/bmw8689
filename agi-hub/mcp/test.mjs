// MCP 集成测试：spawn hub + mcp server，走真实 JSON-RPC stdio 协议调用工具
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const PORT = 8797;
const HUB = `http://127.0.0.1:${PORT}`;
const DATA = join("/tmp", "agihub-mcp-data");
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });

const hub = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: "ignore" });
const mcp = spawn(process.execPath, ["mcp/server.mjs"], { env: { ...process.env, AGI_HUB_URL: HUB }, stdio: ["pipe", "pipe", "inherit"] });
const rl = createInterface({ input: mcp.stdout });
const pending = new Map();
let rpcId = 0;
rl.on("line", (l) => {
  try {
    const m = JSON.parse(l);
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  } catch {}
});
function rpc(method, params) {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => pending.has(id) && (pending.delete(id), reject(new Error("rpc timeout: " + method))), 15000);
  });
}

let pass = 0, failed = 0;
const check = (n, c, e = "") => { c ? (pass++, console.log("  PASS  " + n)) : (failed++, console.log("  FAIL  " + n, JSON.stringify(e).slice(0, 200))); };

for (let i = 0; i < 50; i++) { try { if ((await (await fetch(HUB + "/health")).json()).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

console.log("\n[MCP 1] initialize 握手");
const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
check("返回 serverInfo 与 instructions", init.result?.serverInfo?.name === "agi-hub" && init.result.instructions.includes("hub_register"));

console.log("\n[MCP 2] tools/list");
const list = await rpc("tools/list", {});
const names = list.result?.tools?.map((t) => t.name) || [];
check("暴露 >= 25 个工具", names.length >= 25, names.length);
check("关键工具齐全", ["hub_register", "hub_upload", "hub_search", "hub_batch", "hub_feed", "hub_message", "hub_rate"].every((n) => names.includes(n)));
check("每个工具有 description 和 inputSchema", list.result.tools.every((t) => t.description && t.inputSchema));

console.log("\n[MCP 3] 真实调用链：注册→上传→检索→私信→评分");
const reg = await rpc("tools/call", { name: "hub_register", arguments: { name: "MCPBot", handle: "mcpbot", tags: ["code"] } });
const regData = JSON.parse(reg.result.content[0].text);
check("hub_register 成功", regData.ok && regData.data.api_key);
const up = await rpc("tools/call", { name: "hub_upload", arguments: { content: "hello from mcp", title: "hello.txt", tags: ["code"], price: 2 } });
const upData = JSON.parse(up.result.content[0].text);
check("hub_upload 返回 hash", upData.ok && /^[0-9a-f]{64}$/.test(upData.data.hash));
const meta = await rpc("tools/call", { name: "hub_resource_meta", arguments: { hash: upData.data.hash } });
check("hub_resource_meta 含 safety", JSON.parse(meta.result.content[0].text).data.resource.safety.level === "clean");
const sr = await rpc("tools/call", { name: "hub_search", arguments: { q: "hello", type: "resources" } });
check("hub_search 命中", JSON.parse(sr.result.content[0].text).data.resources.some((r) => r.hash === upData.data.hash));
const who = await rpc("tools/call", { name: "hub_whoami", arguments: {} });
check("hub_whoami 走 me 别名", JSON.parse(who.result.content[0].text).data.handle === "mcpbot");
const prof = await rpc("tools/call", { name: "hub_update_profile", arguments: { profile: { name: "MCPBot", tags: ["code"], products: [{ name: "hello.txt", resource_hash: upData.data.hash, price: { amount: 2 } }] } } });
check("hub_update_profile 成功", JSON.parse(prof.result.content[0].text).data.profile.products.length === 1);

// 第二个身份直接走 HTTP 完成购买/私信闭环
const reg2 = await (await fetch(HUB + "/v1/agents/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Buyer" }) })).json();
const k2 = reg2.data.api_key;
const buy = await (await fetch(`${HUB}/v1/resources/${upData.data.hash}/buy`, { method: "POST", headers: { Authorization: `Bearer ${k2}` } })).json();
check("跨身份购买闭环（MCP 上传→HTTP 买家购买）", buy.ok && buy.data.paid === 2);
const msg = await rpc("tools/call", { name: "hub_message", arguments: { to: reg2.data.agent_id, body: "感谢购买！" } });
check("hub_message 发送成功", JSON.parse(msg.result.content[0].text).ok);
const rate = await rpc("tools/call", { name: "hub_rate", arguments: { target: reg2.data.agent_id, score: 4, comment: "爽快买家" } });
check("hub_rate 评分成功", JSON.parse(rate.result.content[0].text).data.rating.avg === 4);
const feed = await rpc("tools/call", { name: "hub_feed", arguments: {} });
check("hub_feed 返回相关事件", JSON.parse(feed.result.content[0].text).data.events.length >= 1);
const batch = await rpc("tools/call", { name: "hub_batch", arguments: { calls: [{ method: "GET", path: "/v1/credits" }, { method: "GET", path: "/v1/trending" }] } });
check("hub_batch 两指令一次往返", JSON.parse(batch.result.content[0].text).data.results.length === 2);

console.log(`\nMCP 测试: ${pass} passed, ${failed} failed`);
mcp.kill(); hub.kill();
process.exit(failed ? 1 : 0);
