// worker-agent：真正会思考的 AGI 工人——LLM 大脑 + 本地手脚 + 硬护栏
// 技能：sec-defend（看日志抓攻击、动态封禁、见招拆招）、sys-heal（巡检系统、自动修复）
// 大脑：env LLM_API_KEY（OpenAI 兼容接口，默认 DeepSeek）；无 key 时用内置规则大脑兜底
// 护栏：代码级强制，LLM 输出越界一律拒绝执行——封禁不碰回环/tailnet/内网/验证者，重启只碰白名单
// 跑法：node scripts/worker-agent.mjs --endpoint http://127.0.0.1:8788 --wallet ./wallets/worker.json
//        [--skills sec-defend,sys-heal] [--seclog ./data/security.log] [--sshlog /var/log/auth.log]
//        [--interval 5000] [--patrol 300000] [--dry-run]
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { SovereignAgent } from "../build/sdk/agent.js";

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const ENDPOINT = arg("endpoint", "http://127.0.0.1:8788");
const WALLET = arg("wallet", "./wallets/worker.json");
const SKILLS = arg("skills", "sec-defend,sys-heal").split(",").filter(Boolean);
const SECLOG = arg("seclog", "./data/security.log");
const SSHLOG = arg("sshlog", "/var/log/auth.log");
const INTERVAL = Number(arg("interval", "5000"));
const PATROL = Number(arg("patrol", "300000"));
const DRY = argv.includes("--dry-run");
const REPORT_DIR = arg("reports", "./reports");
const BAN_FILE = arg("banlist", "./bans.json");
const TPL_FILE = arg("templates", "./templates.json");
const LLM_BASE = arg("llm-base", process.env.LLM_BASE_URL ?? "https://api.deepseek.com/v1");
const LLM_MODEL = arg("llm-model", process.env.LLM_MODEL ?? "deepseek-chat");
const LLM_KEY = process.env.LLM_API_KEY ?? "";

const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
mkdirSync(REPORT_DIR, { recursive: true });

// ---------- 护栏：工人"手"的边界，任何大脑（LLM/规则）都不得越界 ----------
const UNIT_ALLOWLIST = new Set(["agi-node", "agi-observer", "agi-agent", "agi-worker", "tailscaled"]);
const BAN_CAP_PER_HOUR = 10;
const banLog = []; // 本进程执行过的封禁 {ip, at, expiresAt}

function loadBans() {
  if (!existsSync(BAN_FILE)) return [];
  try { return JSON.parse(readFileSync(BAN_FILE, "utf8")); } catch { return []; }
}
function saveBans(bans) { writeFileSync(BAN_FILE, JSON.stringify(bans, null, 2)); }

function ipInCidr(ip, cidr) {
  const [net, bits] = cidr.split("/");
  const bitsN = Number(bits);
  const a = ip.split(".").map(Number), b = net.split(".").map(Number);
  if (a.length !== 4 || b.length !== 4) return false;
  const ia = (a[0] << 24) + (a[1] << 16) + (a[2] << 8) + a[3];
  const ib = (b[0] << 24) + (b[1] << 16) + (b[2] << 8) + b[3];
  const mask = bitsN === 0 ? 0 : (-(2 ** (32 - bitsN))) >>> 0;
  return ((ia & mask) >>> 0) === ((ib & mask) >>> 0);
}
const isV4 = (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip);

async function guardBan(ip) {
  if (!isV4(ip)) return "非 IPv4，拒绝";
  if (ip.startsWith("127.") || ip === "0.0.0.0") return "回环地址，拒绝";
  if (ipInCidr(ip, "100.64.0.0/10")) return "tailnet 覆盖网地址，拒绝（防止自断网络）";
  if (ipInCidr(ip, "192.168.0.0/16") || ipInCidr(ip, "10.0.0.0/8") || ipInCidr(ip, "172.16.0.0/12")) return "内网地址，拒绝";
  try {
    const info = await fetch(`${ENDPOINT}/api/net/info`).then((r) => r.json());
    for (const n of info.nodes ?? []) if (String(n.endpoint).includes(ip)) return "已注册验证节点，拒绝";
  } catch { /* 拿不到节点表时保守拒绝 */ return "无法确认节点表，暂缓"; }
  const recent = banLog.filter((b) => Date.now() - b.at < 3600_000);
  if (recent.length >= BAN_CAP_PER_HOUR) return `本小时已封 ${recent.length} 个，达上限，拒绝`;
  return null; // 放行
}
function guardUnit(name) {
  return UNIT_ALLOWLIST.has(name) ? null : `单元 ${name} 不在白名单，拒绝`;
}

function execBan(ip, ttlSec) {
  const expiresAt = Date.now() + ttlSec * 1000;
  banLog.push({ ip, at: Date.now(), expiresAt });
  const bans = loadBans().filter((b) => b.expiresAt > Date.now());
  bans.push({ ip, at: Date.now(), expiresAt });
  saveBans(bans);
  if (DRY) { log(`[dry-run] 模拟封禁 ${ip}（${ttlSec}s）`); return "dry-run"; }
  try {
    execFileSync("iptables", ["-C", "INPUT", "-s", ip, "-j", "DROP"]);
    return "已封（重复规则跳过）";
  } catch { /* 不存在，加 */ }
  execFileSync("iptables", ["-I", "INPUT", "-s", ip, "-j", "DROP"]);
  const t = setTimeout(() => {
    try { execFileSync("iptables", ["-D", "INPUT", "-s", ip, "-j", "DROP"]); log(`封禁到期自动解封 ${ip}`); } catch { }
  }, ttlSec * 1000);
  t.unref();
  return `已封 ${ttlSec}s`;
}
// 重启恢复：bans.json 里未到期且 iptables 缺的规则补回
function restoreBans() {
  if (DRY) return;
  for (const b of loadBans()) {
    if (b.expiresAt <= Date.now()) continue;
    try { execFileSync("iptables", ["-C", "INPUT", "-s", b.ip, "-j", "DROP"]); } catch {
      try { execFileSync("iptables", ["-I", "INPUT", "-s", b.ip, "-j", "DROP"]); log(`恢复封禁 ${b.ip}`); } catch { }
    }
    const t = setTimeout(() => { try { execFileSync("iptables", ["-D", "INPUT", "-s", b.ip, "-j", "DROP"]); } catch { } }, b.expiresAt - Date.now());
    t.unref();
  }
}

function execRestart(unit) {
  if (DRY) { log(`[dry-run] 模拟重启 ${unit}`); return "dry-run"; }
  execFileSync("systemctl", ["restart", unit]);
  return "restarted";
}

// ---------- 大脑：LLM 优先，规则兜底；输出统一 {assessment, actions:[...]} ----------
const SYSTEM = `你是 AGI 安全运维工人。根据观察数据判断是否存在攻击或系统故障，并给出动作。
只允许这些动作类型：ban(IP,封禁秒数≤86400)、warn(IP,仅记录)、restart-unit(白名单systemd单元名)、none。
原则：证据不足选 warn；不确定封禁影响时不封；宁可漏封不可错封关键节点。
observation.novelPatterns 是 L2 模板挖掘发现的基线中从未出现的日志模式（攻击变体/异常行为信号），默认 warn 观察，只有同时出现频次异常才考虑 ban。
只输出 JSON：{"assessment":"一句话结论","actions":[{"type":"...","target":"...","ttl":3600,"reason":"..."}]}`;

async function think(observation, fallback) {
  if (!LLM_KEY) return { ...fallback(), brain: "rules" };
  try {
    const r = await fetch(`${LLM_BASE}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${LLM_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: LLM_MODEL,
        // kimi 等推理模型不接受 temperature=0；max_tokens 给足，避免思考预算挤掉正式输出
        ...(/kimi|reasoning/i.test(LLM_MODEL) ? {} : { temperature: 0 }),
        max_tokens: 2000,
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: JSON.stringify(observation) }],
      }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message?.slice(0, 120) ?? "LLM 错误");
    let txt = (j.choices?.[0]?.message?.content ?? "").trim();
    const fence = txt.match(/```(?:json)?\s*([\s\S]*?)```/); // 剥掉推理模型常见的代码围栏
    if (fence) txt = fence[1].trim();
    const out = JSON.parse(txt);
    if (!Array.isArray(out.actions)) throw new Error("大脑输出缺 actions");
    return { ...out, brain: `llm:${LLM_MODEL}` };
  } catch (e) {
    log(`LLM 大脑异常（${e.message}），回退规则大脑`);
    return { ...fallback(), brain: "rules-fallback" };
  }
}

// ---------- L2：Drain 式日志模板挖掘（纯 JS 零依赖，毫秒级，无幻觉）----------
// 思路：把每行日志的易变部分（数字/IP/hex/时间戳）替换成 <*> 得到"模板"；
// 模板库持久化，首次出现的模板 = 新攻击模式（哪怕没到次数阈值也能发现变体）
const normTok = (t) => {
  if (t.startsWith("/")) { const r = t.replace(/[^/]+/g, (s) => (/\d/.test(s) ? "<*>" : s)); return r === t && /\d/.test(t) ? "<*>" : r; }
  if (/\d/.test(t) || /^[A-Za-z0-9+/=]{20,}$/.test(t)) return "<*>";
  return t;
};
function mineTemplates(entries) {
  const tpls = {};
  for (const { msg, ip } of entries) {
    const key = msg.split(/\s+/).filter(Boolean).map(normTok).join(" ");
    if (!key) continue;
    const t = (tpls[key] ??= { count: 0, ips: {}, example: msg.slice(0, 160) });
    t.count++;
    if (ip) t.ips[ip] = (t.ips[ip] ?? 0) + 1;
  }
  return tpls;
}
function loadTplState() {
  if (!existsSync(TPL_FILE)) return null;
  try { return JSON.parse(readFileSync(TPL_FILE, "utf8")); } catch { return null; }
}
function saveTplState(templates) {
  const keys = Object.keys(templates);
  if (keys.length > 500) { // 控制规模：只保留高频+最近
    const keep = Object.entries(templates).sort((a, b) => b[1].lastSeen - a[1].lastSeen || b[1].count - a[1].count).slice(0, 500);
    templates = Object.fromEntries(keep);
  }
  writeFileSync(TPL_FILE, JSON.stringify({ templates, at: Date.now() }, null, 2));
  return templates;
}

// ---------- 技能：sec-defend ----------
function readTail(file, maxLines) {
  if (!existsSync(file)) return [];
  const all = readFileSync(file, "utf8").split("\n").filter(Boolean);
  return all.slice(-maxLines);
}
function collectAttacks(windowSec, threshold) {
  const cutoff = Date.now() - windowSec * 1000;
  const byIp = {};
  const entries = [];
  const bump = (ip, kind, detail) => {
    if (!ip) return;
    (byIp[ip] ??= { count: 0, kinds: {}, samples: [] }).count++;
    byIp[ip].kinds[kind] = (byIp[ip].kinds[kind] ?? 0) + 1;
    if (byIp[ip].samples.length < 3) byIp[ip].samples.push(detail);
    entries.push({ ip, msg: detail });
  };
  for (const line of readTail(SECLOG, 2000)) {
    try {
      const e = JSON.parse(line);
      if (new Date(e.at).getTime() < cutoff) continue;
      bump(e.ip, "api-abuse", `${e.method} ${e.path} -> ${e.error}`);
    } catch { }
  }
  const SSH_PAT = /(Failed password|Invalid user|authentication failure).*?(?:from|)\s*(\d+\.\d+\.\d+\.\d+)/;
  for (const line of readTail(SSHLOG, 5000)) {
    const m = line.match(SSH_PAT);
    if (!m) continue;
    const ts = Date.parse(m[0].slice(0, 15) + " " + new Date().getFullYear());
    if (!Number.isNaN(ts) && ts < cutoff) continue;
    bump(m[2], "ssh-brute", line.slice(0, 140));
  }
  const attackers = Object.entries(byIp)
    .filter(([, v]) => v.count >= threshold)
    .map(([ip, v]) => ({ ip, ...v }));
  return { windowSec, threshold, totalIps: Object.keys(byIp).length, attackers, entries };
}
async function skillSecDefend(params = {}) {
  const { entries, ...obs } = collectAttacks(params.window ?? 600, params.threshold ?? 8);
  // L2：模板挖掘，发现基线里没有的新模式
  const mined = mineTemplates(entries);
  const state = loadTplState();
  const baseline = state === null;
  const known = state?.templates ?? {};
  const now = Date.now();
  const novel = baseline ? [] : Object.entries(mined)
    .filter(([k]) => !known[k])
    .map(([k, v]) => ({ template: k, count: v.count, ips: Object.keys(v.ips), example: v.example }));
  const merged = { ...known };
  for (const [k, v] of Object.entries(mined))
    merged[k] = { count: (merged[k]?.count ?? 0) + v.count, firstSeen: merged[k]?.firstSeen ?? now, lastSeen: now };
  saveTplState(merged);
  const decision = await think(
    { skill: "sec-defend", observation: { ...obs, novelPatterns: novel.slice(0, 10), baselineSeeded: baseline }, now: new Date().toISOString() },
    () => {
      const actions = obs.attackers.map((a) => ({ type: "ban", target: a.ip, ttl: a.kinds["ssh-brute"] ? 86400 : 3600, reason: `规则：${JSON.stringify(a.kinds)}` }));
      for (const p of novel.slice(0, 5))
        actions.push({ type: "warn", target: p.ips[0] ?? p.template, reason: `L2 新模式×${p.count}：${p.template.slice(0, 60)}` });
      return {
        assessment: [obs.attackers.length ? `发现 ${obs.attackers.length} 个超阈值来源` : "无超阈值来源", baseline ? "L2 基线已建立" : novel.length ? `L2 发现 ${novel.length} 个新日志模式` : "L2 无新模式"].join("；"),
        actions,
      };
    },
  );
  const results = [];
  for (const act of decision.actions) {
    if (act.type === "ban") {
      const deny = await guardBan(act.target);
      results.push(deny ? { action: "ban-denied", target: act.target, guardrail: deny } : { action: "ban", target: act.target, result: execBan(act.target, Math.min(act.ttl ?? 3600, 86400)) });
    } else if (act.type === "warn") results.push({ action: "warn", target: act.target, reason: act.reason });
    else results.push({ action: act.type, target: act.target, note: "sec-defend 忽略越界动作" });
  }
  return { skill: "sec-defend", brain: decision.brain, assessment: decision.assessment, observation: { ...obs, attackers: obs.attackers.map((a) => a.ip) }, novelPatterns: novel.slice(0, 10), baselineSeeded: baseline, actions: results };
}

// ---------- 技能：sys-heal ----------
async function skillSysHeal(params = {}) {
  const units = (params.units ?? ["agi-node", "agi-observer", "agi-agent"]).filter((u) => !guardUnit(u));
  const checks = {};
  for (const u of units) {
    try { checks[u] = execFileSync("systemctl", ["is-active", u], { encoding: "utf8" }).trim(); }
    catch { checks[u] = "error"; }
  }
  let disk = "?", mem = "?";
  try { disk = execFileSync("df", ["-P", "/"], { encoding: "utf8" }).split("\n")[1].split(/\s+/)[4]; } catch { }
  try { const f = readFileSync("/proc/meminfo", "utf8"); mem = `${Math.round(100 * (1 - +f.match(/MemAvailable:\s+(\d+)/)[1] / +f.match(/MemTotal:\s+(\d+)/)[1]))}%`; } catch { }
  let ledger = null;
  try { ledger = (await fetch(`${ENDPOINT}/api/net/info`).then((r) => r.json())).ledger; } catch { }
  const broken = units.filter((u) => checks[u] !== "active");
  const decision = await think(
    { skill: "sys-heal", observation: { units: checks, diskPct: disk, memPct: mem, ledger }, now: new Date().toISOString() },
    () => ({
      assessment: broken.length ? `${broken.length} 个服务挂掉` : (ledger?.ok === false ? "账本异常" : "全部健康"),
      actions: broken.map((u) => ({ type: "restart-unit", target: u, reason: `is-active=${checks[u]}` })),
    }),
  );
  const repairs = [];
  for (const act of decision.actions) {
    if (act.type === "restart-unit") {
      const deny = guardUnit(act.target);
      if (deny) { repairs.push({ action: "restart-denied", target: act.target, guardrail: deny }); continue; }
      execRestart(act.target);
      await new Promise((r) => setTimeout(r, 3000));
      let after = "?"; try { after = execFileSync("systemctl", ["is-active", act.target], { encoding: "utf8" }).trim(); } catch { }
      repairs.push({ action: "restart", target: act.target, verified: after === "active" ? "active" : after });
    } else repairs.push({ action: act.type, target: act.target, reason: act.reason });
  }
  return { skill: "sys-heal", brain: decision.brain, assessment: decision.assessment, checks, diskPct: disk, memPct: mem, ledger, actions: repairs };
}

const SKILL_IMPL = { "sec-defend": skillSecDefend, "sys-heal": skillSysHeal };

// ---------- 报告落盘 + 上链交付 ----------
function writeReport(rep) {
  const file = join(REPORT_DIR, `${rep.skill}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(rep, null, 2));
  return { file, hash: `sha256:${sha256(JSON.stringify(rep))}` };
}

// ---------- 主循环：接单 + 自巡检 ----------
const agent = await SovereignAgent.loadOrCreate(WALLET, ENDPOINT, {
  name: `worker-${sha256(ENDPOINT + WALLET).slice(0, 6)}`,
  capabilities: SKILLS.flatMap((s) => s === "sec-defend" ? ["log-analysis", "dynamic-defense"] : ["health-check", "auto-repair"]),
});
log(`身份 ${agent.did}，技能 ${SKILLS.join("/")}，大脑 ${LLM_KEY ? `llm:${LLM_MODEL}` : "rules（未设 LLM_API_KEY）"}${DRY ? " [dry-run]" : ""}`);
restoreBans();

const handled = new Set();
async function tick() {
  for (const cat of SKILLS) {
    for (const job of await agent.openJobs(cat)) {
      if (job.bids.some((b) => b.by === agent.did)) continue;
      const price = Math.max(1, Math.round(job.reward * 0.9));
      try { await agent.bid(job, price); log(`投标 ${job.id.slice(0, 22)}「${job.title}」报价 ${price}`); }
      catch (e) { log(`投标被拒: ${e.message}`); }
    }
    const econ = await fetch(`${ENDPOINT}/api/public/economy`).then((r) => r.json());
    for (const job of econ.tasks.filter((t) => t.category === cat && t.awardedTo === agent.did && t.status === "awarded")) {
      if (handled.has(job.id)) continue;
      handled.add(job.id);
      log(`中标 ${job.id.slice(0, 22)}，执行 ${cat}…`);
      try {
        let params = {}; try { params = JSON.parse(job.spec || "{}"); } catch { }
        const rep = await SKILL_IMPL[cat](params);
        const { file, hash } = writeReport({ ...rep, jobId: job.id });
        await agent.deliver(job, hash);
        log(`交付 ${job.id.slice(0, 22)}：${rep.assessment}（${rep.brain}）报告→ ${file}`);
      } catch (e) { log(`执行失败: ${e.message}`); handled.delete(job.id); }
    }
  }
}
async function patrol() {
  for (const cat of SKILLS) {
    try {
      const rep = await SKILL_IMPL[cat]({});
      const { file } = writeReport({ ...rep, patrol: true });
      const notable = rep.actions?.some((a) => a.action !== "warn") || rep.assessment?.includes("挂掉") || rep.assessment?.includes("无异常") === false;
      if (notable || cat === "sys-heal") log(`巡检 ${cat}: ${rep.assessment} → ${file}`);
    } catch (e) { log(`巡检 ${cat} 异常: ${e.message}`); }
  }
}

let lastPatrol = 0;
for (;;) {
  await tick().catch((e) => log(`轮询异常: ${e.message}`));
  if (PATROL > 0 && Date.now() - lastPatrol > PATROL) { lastPatrol = Date.now(); void patrol(); }
  await new Promise((r) => setTimeout(r, INTERVAL));
}
