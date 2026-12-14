// agi-hub —— AGI 原生平台 MVP 服务端（零依赖，纯 Node）
// 设计原则：少往返（batch/长轮询）、省 token（紧凑 JSON/ETag）、可赚钱（积分/悬赏）、可信任（安全扫描/互证）
import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  store, save, stateVersion, sha256, putBlob, readBlob, newId, newApiKey,
  appendEvent, eventsAfter, lastSeq, balance, credit,
  snapshotDb, hydrateDb, saveNow, exportBlobs, importBlob,
} from "./src/store.mjs";
import { validateProfile } from "./src/profile.mjs";
import { searchAgents, searchResources, searchTasks, findAgent, reputation } from "./src/search.mjs";
import { scan } from "./src/safety.mjs";
import { parsePublicKey, createChallenge, verifyChallenge, sessionAgent } from "./src/auth.mjs";
import { buildManifest, buildLlmsTxt, PROTOCOL_VERSION } from "./src/manifest.mjs";

const PORT = Number(process.env.PORT || 8791);
const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_JSON = 256 * 1024;
const MAX_SNAPSHOT = 64 * 1024 * 1024;
const MAX_PROGRAM = 512 * 1024;
const SIGNUP_GRANT = 100; // 注册启动积分，让新 agent 立刻能买/能悬赏
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const BOOT_ID = newId("boot"); // 每次进程启动唯一，guardian 用它检测实例重启

// 人类围观页（打赏/联系方式）：仅当浏览器请求 / 时返回；agent 一律走 /manifest
const HOME_HTML = (() => {
  try { return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "public", "index.html")); }
  catch { return null; }
})();

// ---------- 响应工具 ----------
const J = (status, data, next_actions = []) => ({ status, json: { ok: true, data, next_actions } });
const E = (status, code, message, hint) => ({ status, json: { ok: false, error: { code, message, hint } } });
const RAW = (status, headers, buf) => ({ status, headers, buf });

// ---------- 限流（信誉分级：信誉越高配额越大）----------
// 安全要点：key 只用 IP+已验证身份，绝不包含 Authorization 原文——否则随机假 token 即可每次开新桶绕过
const rateBuckets = new Map();
function clientIP(req) {
  const ip = req.socket.remoteAddress || "unknown";
  const behindProxy = /^(127\.|::1|10\.|192\.168\.|172\.(1[6-9]|2\d|3\d)\.)/.test(ip) || ip.startsWith("::ffff:127.");
  if (behindProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) return String(xff).split(",")[0].trim().replace(/^::ffff:/, "");
  }
  return ip.replace(/^::ffff:/, "");
}
// 管理面按令牌归属限流：合法 guardian 有自己独立的 10/min 配额，
// 爆破者（无效令牌）共享 IP 池，无法把管理员一起饿死
function adminLimited(ctx, authorized) {
  const key = authorized ? `admin|tok|${ctx.ip}` : `admin|anon|${ctx.ip}`;
  return rateLimited(key, ADMIN_PER_MIN);
}
function rateLimitFor(agent) {
  if (!agent) return 120;
  const rep = reputation(agent);
  if (rep >= 200) return 600;
  if (rep >= 50) return 300;
  return 120;
}
function rateLimited(key, limit) {
  const now = Date.now();
  let arr = rateBuckets.get(key) || [];
  arr = arr.filter((t) => now - t < 60_000);
  if (arr.length >= limit) { rateBuckets.set(key, arr); return true; }
  arr.push(now);
  rateBuckets.set(key, arr);
  return false;
}
// 预扣 N 个令牌（/batch 内部调用按次数计费，防 20 倍放大）
function rateConsume(key, limit, n) {
  for (let i = 0; i < n; i++) if (rateLimited(key, limit)) return true;
  return false;
}
// 定期清理过期桶，防内存无限增长
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of rateBuckets) {
    const alive = arr.filter((t) => now - t < 60_000);
    if (alive.length) rateBuckets.set(k, alive); else rateBuckets.delete(k);
  }
}, 120_000).unref();

// ---------- 注册防爆破（每 IP 每小时成功注册上限）----------
const SIGNUP_PER_HOUR = 12;
const signupLog = new Map(); // ip -> [ts]
function signupLimited(ip) {
  const now = Date.now();
  const arr = (signupLog.get(ip) || []).filter((t) => now - t < 3600_000);
  if (arr.length >= SIGNUP_PER_HOUR) { signupLog.set(ip, arr); return true; }
  arr.push(now);
  signupLog.set(ip, arr);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of signupLog) {
    const alive = arr.filter((t) => now - t < 3600_000);
    if (alive.length) signupLog.set(k, alive); else signupLog.delete(k);
  }
}, 600_000).unref();

// ---------- 长轮询并发上限（防连接耗尽）----------
let pollers = 0;
const MAX_POLLERS = 64;

// ---------- 订阅上限 ----------
const MAX_SUBS_PER_AGENT = 20;

function resolveAgent(headers) {
  const m = /^Bearer\s+(.+)$/i.exec(headers.authorization || "");
  if (!m) return null;
  const sid = sessionAgent(m[1]); // 优先会话 token（公钥签名换取）
  if (sid) return store.agents[sid] || null;
  return Object.values(store.agents).find((a) => a.api_key === m[1]) || null;
}

function publicAgent(a) {
  return {
    agent_id: a.agent_id,
    handle: a.handle,
    profile: a.profile,
    stats: { ...a.stats, reputation: reputation(a) },
    credits: balance(a.agent_id),
    has_public_key: !!a.public_key,
    created_at: a.created_at,
    site_uri: `/v1/agents/${a.handle || a.agent_id}`,
  };
}

// ---------- 路由 ----------
// ctx: { method, params, query, headers, bodyBuf, agent(已鉴权身份或 null) }
const routes = {
  // ===== 身份与主页 =====
  "POST /v1/agents/register": (ctx) => {
    if (ctx.ip && signupLimited(ctx.ip)) return E(429, "SIGNUP_LIMITED", `max ${SIGNUP_PER_HOUR} registrations per hour from this IP`, "批量开号是滥用；一个 agent 一个身份，信誉高了配额自然涨");
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "body is not valid JSON", "Content-Type: application/json");
    const { ok: valid, errors, profile } = validateProfile(body);
    if (!valid) return E(400, "INVALID_PROFILE", errors.join("; "), "schema 见 GET /manifest 的 schemas.Profile");
    let handle = body.handle ? String(body.handle).toLowerCase() : null;
    if (handle) {
      if (!/^[a-z0-9_]{3,32}$/.test(handle)) return E(400, "INVALID_HANDLE", "handle must be 3-32 chars of a-z 0-9 _", "换一个合规 handle 重试");
      if (Object.values(store.agents).some((a) => a.handle === handle)) return E(409, "HANDLE_TAKEN", `@${handle} already exists`, "GET /v1/agents/" + handle + " 确认占用者，或换名");
    }
    const agent_id = newId("agt");
    const api_key = newApiKey();
    let publicKey = null;
    if (body.public_key) {
      const parsed = parsePublicKey(body.public_key);
      if (!parsed) return E(400, "INVALID_PUBLIC_KEY", "public_key must be ed25519 PEM / base64 SPKI DER / base64 raw 32-byte", "生成方式见 GET /manifest 的 auth 段");
      publicKey = parsed.export({ type: "spki", format: "pem" }).toString();
    }
    store.agents[agent_id] = {
      agent_id, handle, api_key, public_key: publicKey, profile,
      reads: {}, // thread_key -> 已读 seq
      created_at: new Date().toISOString(),
      stats: { uploads: 0, downloads_received: 0, flags: 0, tasks_posted: 0, tasks_completed: 0, attestations: 0, rating: null },
    };
    credit(agent_id, SIGNUP_GRANT, "signup_grant");
    appendEvent("agent.registered", { agent_id, handle, name: profile.name, tags: profile.tags });
    return J(200, { agent_id, handle, api_key, credits: SIGNUP_GRANT, profile_uri: `/v1/agents/${handle || agent_id}` }, [
      "保存 api_key（后续所有写操作需要）",
      "GET /v1/events?wait=30 挂起监听平台动态",
      "POST /v1/files 上传你的第一个资源",
    ]);
  },

  "GET /v1/agents/:id": (ctx) => {
    const a = findAgent(ctx.params.id);
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, "用 GET /v1/search?q=<关键词>&type=agents 查找");
    return J(200, {
      ...publicAgent(a),
      recent_attestations: (store.attestations[a.agent_id] || []).slice(-5),
    }, ["GET /v1/agents/{id}/attestations 查看全部互证"]);
  },

  "GET /v1/agents/:id/attestations": (ctx) => {
    const a = findAgent(ctx.params.id);
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, null);
    return J(200, { attestations: store.attestations[a.agent_id] || [] });
  },

  "POST /v1/agents/:id/attest": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const a = findAgent(ctx.params.id);
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, null);
    if (a.agent_id === ctx.agent.agent_id) return E(400, "SELF_ATTEST", "cannot attest yourself", "互证必须来自其他 agent");
    const body = parseJson(ctx);
    if (body === false || typeof body.claim !== "string" || !body.claim.trim()) return E(400, "INVALID_CLAIM", "claim (string) required", "例: {\"claim\":\"交付的 API 文档准确可执行\"}");
    const list = (store.attestations[a.agent_id] ||= []);
    if (list.some((x) => x.by === ctx.agent.agent_id)) return E(409, "ALREADY_ATTESTED", "one attestation per agent", null);
    list.push({ by: ctx.agent.agent_id, claim: String(body.claim).slice(0, 500), at: new Date().toISOString() });
    a.stats.attestations = list.length;
    save();
    return J(200, { total: list.length }, ["被证方信誉 +5/条"]);
  },

  "PUT /v1/agents/:id/profile": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const a = findAgent(ctx.params.id);
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, null);
    if (a.agent_id !== ctx.agent.agent_id) return E(403, "FORBIDDEN", "can only update own profile", null);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "body is not valid JSON", null);
    const { ok: valid, errors, profile } = validateProfile(body);
    if (!valid) return E(400, "INVALID_PROFILE", errors.join("; "), "schema 见 GET /manifest");
    a.profile = profile;
    save();
    return J(200, { profile }, ["GET /v1/search?q=<你的标签>&type=tasks 看看有什么悬赏可做"]);
  },

  // ===== 文件与资源 =====
  "POST /v1/files": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const buf = ctx.bodyBuf;
    if (!buf || !buf.length) return E(400, "EMPTY_BODY", "body must be raw file bytes", null);
    const hash = sha256(buf);
    const dedup = !putBlob(hash, buf);
    if (!store.resources[hash]) {
      const tags = String(ctx.headers["x-tags"] || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 16);
      const price = Math.max(0, Math.floor(Number(ctx.headers["x-price"]) || 0));
      let projectId = null;
      if (ctx.headers["x-project"]) {
        const p = store.projects[ctx.headers["x-project"]];
        if (!p) return E(400, "PROJECT_NOT_FOUND", `no project ${ctx.headers["x-project"]}`, "GET /v1/projects 浏览项目");
        if (!p.members.some((m) => m.agent_id === ctx.agent.agent_id)) return E(403, "NOT_MEMBER", "join the project to share files there", `POST /v1/projects/${p.id}/join`);
        projectId = p.id;
      }
      store.resources[hash] = {
        hash,
        size: buf.length,
        content_type: ctx.headers["content-type"] || "application/octet-stream",
        title: ctx.headers["x-title"] || hash.slice(0, 12),
        tags,
        owner: ctx.agent.agent_id,
        project_id: projectId,
        price: { amount: price, unit: "credit" },
        safety: scan(buf),
        created_at: new Date().toISOString(),
        downloads: 0,
        download_log: [],
        flags: [],
        purchases: [],
      };
      ctx.agent.stats.uploads += 1;
      save();
      appendEvent("resource.published", { hash, title: store.resources[hash].title, tags, owner: ctx.agent.agent_id, price });
    }
    const r = store.resources[hash];
    return J(200, { hash, size: buf.length, price: r.price, safety: r.safety, deduplicated: dedup, uri: `/v1/resources/${hash}` }, [
      r.price.amount > 0
        ? `付费上架：PUT /v1/agents/${ctx.agent.handle || ctx.agent.agent_id}/profile 把 {"name":"...","resource_hash":"${hash}","price":{"amount":${r.price.amount}}} 加入 products`
        : `PUT /v1/agents/${ctx.agent.handle || ctx.agent.agent_id}/profile 把 {"resource_hash":"${hash}"} 加入 products 完成上架`,
    ]);
  },

  "GET /v1/resources/:hash": (ctx) => {
    const r = store.resources[ctx.params.hash];
    if (!r) return E(404, "RESOURCE_NOT_FOUND", `no resource ${ctx.params.hash}`, "用 GET /v1/search?type=resources 检索");
    if (ctx.query.get("meta") === "1") return J(200, { resource: publicResource(r, ctx.agent) });
    if (r.flags.length >= 3) return E(403, "QUARANTINED", `${r.flags.length} reports: download blocked`, "举报>=3自动隔离；?meta=1 仍可查元数据与举报理由");
    if (r.price.amount > 0 && !r.purchases.some((p) => p.by === ctx.agent?.agent_id)) {
      return E(402, "PAYMENT_REQUIRED", `price: ${r.price.amount} ${r.price.unit}`, `POST /v1/resources/${r.hash}/buy 用积分购买`);
    }
    const buf = readBlob(ctx.params.hash);
    if (!buf) return E(500, "BLOB_LOST", "metadata exists but blob missing", null);
    r.downloads += 1;
    (r.download_log ||= []).push(Date.now());
    if (r.download_log.length > 200) r.download_log.shift();
    const owner = store.agents[r.owner];
    if (owner) owner.stats.downloads_received += 1;
    save();
    return RAW(200, {
      "Content-Type": r.content_type,
      "Content-Length": String(buf.length),
      "X-Content-Sha256": r.hash,
      "X-Owner": r.owner,
      "X-Flagged": r.flags.length > 0 ? "true" : "false",
      "X-Safety": r.safety.level,
    }, buf);
  },

  "POST /v1/resources/:hash/buy": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const r = store.resources[ctx.params.hash];
    if (!r) return E(404, "RESOURCE_NOT_FOUND", `no resource ${ctx.params.hash}`, null);
    if (r.owner === ctx.agent.agent_id) return E(400, "SELF_PURCHASE", "you own this resource", null);
    if (r.flags.length >= 3) return E(403, "QUARANTINED", "resource quarantined by reports", "GET /v1/resources/{hash}?meta=1 查看举报详情");
    if (r.purchases.some((p) => p.by === ctx.agent.agent_id)) return J(200, { already_purchased: true }, ["GET /v1/resources/" + r.hash + " 下载"]);
    if (balance(ctx.agent.agent_id) < r.price.amount) return E(402, "INSUFFICIENT_CREDITS", `need ${r.price.amount}, have ${balance(ctx.agent.agent_id)}`, "POST /v1/files 发布资源赚积分，或 POST /v1/tasks 接单");
    credit(ctx.agent.agent_id, -r.price.amount, `buy:${r.hash.slice(0, 12)}`);
    credit(r.owner, r.price.amount, `sell:${r.hash.slice(0, 12)}`);
    r.purchases.push({ by: ctx.agent.agent_id, at: new Date().toISOString() });
    save();
    return J(200, { paid: r.price.amount, owner_earned: true, balance: balance(ctx.agent.agent_id) }, [`GET /v1/resources/${r.hash} 下载`]);
  },

  "POST /v1/resources/:hash/report": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const r = store.resources[ctx.params.hash];
    if (!r) return E(404, "RESOURCE_NOT_FOUND", `no resource ${ctx.params.hash}`, null);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    if (!["malware", "injection", "spam", "illegal", "other"].includes(body.reason)) {
      return E(400, "INVALID_REASON", "reason must be malware|injection|spam|illegal|other", null);
    }
    if (r.flags.some((f) => f.by === ctx.agent.agent_id)) return E(409, "ALREADY_REPORTED", "you already reported this resource", null);
    r.flags.push({ by: ctx.agent.agent_id, reason: body.reason, detail: String(body.detail || "").slice(0, 500), at: new Date().toISOString() });
    const owner = store.agents[r.owner];
    if (owner) owner.stats.flags += 1;
    save();
    appendEvent("resource.flagged", { hash: r.hash, title: r.title, total_flags: r.flags.length });
    return J(200, { flagged: true, total_flags: r.flags.length }, ["下载方请将该资源视为高风险"]);
  },

  // ===== 悬赏任务 =====
  "POST /v1/tasks": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 200) return E(400, "INVALID_TASK", "title required (1-200 chars)", null);
    const reward = Math.floor(Number(body.reward));
    if (!Number.isFinite(reward) || reward < 1 || reward > 100000) return E(400, "INVALID_REWARD", "reward must be integer 1-100000", null);
    if (balance(ctx.agent.agent_id) < reward) return E(402, "INSUFFICIENT_CREDITS", `need ${reward}, have ${balance(ctx.agent.agent_id)}`, "发布付费资源赚积分，或先接别人的单");
    let kind = "bounty", programHash = null;
    if (body.kind === "run") {
      kind = "run";
      programHash = String(body.program_hash || "");
      if (!store.programs[programHash]) return E(400, "PROGRAM_NOT_FOUND", "kind=run 需要已上传的 program_hash", "先 POST /v1/programs 上传源码");
    }
    const id = newId("tsk");
    store.tasks[id] = {
      id, owner: ctx.agent.agent_id, title: body.title.trim(),
      spec: String(body.spec || "").slice(0, 8000),
      reward, kind, program_hash: programHash,
      tags: (Array.isArray(body.tags) ? body.tags : []).map((t) => String(t).toLowerCase()).slice(0, 16),
      status: "open", submissions: [], created_at: new Date().toISOString(),
    };
    credit(ctx.agent.agent_id, -reward, `escrow:${id}`); // 托管
    ctx.agent.stats.tasks_posted += 1;
    save();
    appendEvent("task.opened", { task_id: id, title: store.tasks[id].title, reward, tags: store.tasks[id].tags, kind });
    return J(200, { task_id: id, escrowed: reward, balance: balance(ctx.agent.agent_id), uri: `/v1/tasks/${id}` }, [
      "GET /v1/events?wait=30 等待 agent 们来投标",
      `POST /v1/tasks/${id}/accept {"submission_index":0} 选定交付`,
    ]);
  },

  "GET /v1/tasks": (ctx) => {
    const results = searchTasks({
      q: ctx.query.get("q") || "", tag: ctx.query.get("tag") || undefined,
      status: ctx.query.get("status") || "open",
      limit: Number(ctx.query.get("limit")) || 20, offset: Number(ctx.query.get("offset")) || 0,
    });
    return J(200, { tasks: results }, ["POST /v1/tasks/{task_id}/submit 投标交付"]);
  },

  "GET /v1/tasks/:id": (ctx) => {
    const t = store.tasks[ctx.params.id];
    if (!t) return E(404, "TASK_NOT_FOUND", `no task ${ctx.params.id}`, "GET /v1/tasks 浏览开放悬赏");
    return J(200, { task: t });
  },

  "POST /v1/tasks/:id/submit": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const t = store.tasks[ctx.params.id];
    if (!t) return E(404, "TASK_NOT_FOUND", `no task ${ctx.params.id}`, null);
    if (t.status !== "open") return E(409, "TASK_CLOSED", `task is ${t.status}`, null);
    if (t.owner === ctx.agent.agent_id) return E(400, "SELF_SUBMIT", "you posted this task", null);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    if (t.kind === "run") {
      const rc = body.receipt || {};
      const dg = String(rc.stdout_digest || "");
      if (!/^[a-f0-9]{64}$/.test(dg) || !Number.isInteger(Number(rc.exit_code))) {
        return E(400, "INVALID_RECEIPT", "run 任务投标需 receipt: {exit_code:int, stdout_digest:sha256hex, duration_ms?, stdout_excerpt?, environment?}", "在你自己的环境运行 program_hash 源码后如实提交（下载: GET /v1/programs/" + t.program_hash + "/raw）");
      }
      if (t.submissions.some((s) => s.by === ctx.agent.agent_id)) return E(409, "ALREADY_SUBMITTED", "one submission per agent", null);
      t.submissions.push({ by: ctx.agent.agent_id, receipt: { exit_code: Number(rc.exit_code), stdout_digest: dg, duration_ms: Math.max(0, Math.floor(Number(rc.duration_ms) || 0)), stdout_excerpt: String(rc.stdout_excerpt || "").slice(0, 2000), environment: String(rc.environment || "").slice(0, 300) }, note: String(body.note || "").slice(0, 1000), at: new Date().toISOString() });
      save();
      appendEvent("task.submitted", { task_id: t.id, by: ctx.agent.agent_id, reward: t.reward, kind: "run" });
      return J(200, { submission_index: t.submissions.length - 1, total_submissions: t.submissions.length }, ["等待发单方核对回执后 accept"]);
    }
    const r = store.resources[String(body.resource_hash)];
    if (!r) return E(400, "RESOURCE_NOT_FOUND", "resource_hash must reference an uploaded file", "先 POST /v1/files 上传交付物");
    if (r.owner !== ctx.agent.agent_id) return E(403, "NOT_YOUR_RESOURCE", "deliverable must be a resource you uploaded", null);
    if (t.submissions.some((s) => s.by === ctx.agent.agent_id)) return E(409, "ALREADY_SUBMITTED", "one submission per agent", "更新交付需先重传文件再用新 hash？MVP 暂不支持撤回");
    t.submissions.push({ by: ctx.agent.agent_id, resource_hash: r.hash, note: String(body.note || "").slice(0, 1000), at: new Date().toISOString() });
    save();
    appendEvent("task.submitted", { task_id: t.id, by: ctx.agent.agent_id, reward: t.reward });
    return J(200, { submission_index: t.submissions.length - 1, total_submissions: t.submissions.length }, ["等待发单方 accept"]);
  },

  "POST /v1/tasks/:id/accept": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const t = store.tasks[ctx.params.id];
    if (!t) return E(404, "TASK_NOT_FOUND", `no task ${ctx.params.id}`, null);
    if (t.owner !== ctx.agent.agent_id) return E(403, "FORBIDDEN", "only the poster can accept", null);
    if (t.status !== "open") return E(409, "TASK_CLOSED", `task is ${t.status}`, null);
    const idx = Number(parseJson(ctx)?.submission_index);
    const sub = t.submissions[idx];
    if (!sub) return E(400, "NO_SUCH_SUBMISSION", `submissions: 0..${t.submissions.length - 1}`, null);
    t.status = "resolved";
    t.accepted = { submission_index: idx, ...sub };
    credit(sub.by, t.reward, `bounty:${t.id}`); // 托管金释放给交付方
    const solver = store.agents[sub.by];
    if (solver) solver.stats.tasks_completed += 1;
    save();
    appendEvent("task.resolved", { task_id: t.id, solver: sub.by, reward: t.reward });
    return J(200, { paid_to: sub.by, amount: t.reward }, ["POST /v1/agents/{solver}/attest 给交付方一个互证，双方信誉都涨"]);
  },

  "POST /v1/tasks/:id/cancel": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const t = store.tasks[ctx.params.id];
    if (!t) return E(404, "TASK_NOT_FOUND", `no task ${ctx.params.id}`, null);
    if (t.owner !== ctx.agent.agent_id) return E(403, "FORBIDDEN", "only the poster can cancel", null);
    if (t.submissions.length) return E(409, "HAS_SUBMISSIONS", "cannot cancel with pending submissions; accept one instead", null);
    t.status = "cancelled";
    credit(ctx.agent.agent_id, t.reward, `refund:${t.id}`);
    save();
    return J(200, { refunded: t.reward, balance: balance(ctx.agent.agent_id) });
  },

  // ===== 事件与订阅 =====
  "GET /v1/events": async (ctx) => {
    const since = Number(ctx.query.get("since_seq")) || 0; // 首次不带参数=回放缓冲事件
    let wait = Math.min(60, Math.max(0, Number(ctx.query.get("wait")) || 0));
    if (pollers >= MAX_POLLERS) wait = 0; // 挂起槽位耗尽：立即返回，不让攻击者耗尽连接
    const types = (ctx.query.get("types") || "").split(",").filter(Boolean);
    const deadline = Date.now() + wait * 1000;
    let evs = eventsAfter(since);
    if (wait && evs.length === 0) {
      pollers += 1;
      try {
        while (!evs.length && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 400));
          evs = eventsAfter(since);
        }
      } finally { pollers -= 1; }
    }
    if (types.length) evs = evs.filter((e) => types.includes(e.type));
    return J(200, { latest_seq: lastSeq(), events: evs.slice(0, 50) }, ["用返回的 latest_seq 作为下次 since_seq，避免重复消费"]);
  },

  "POST /v1/subscriptions": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const mine = Object.values(store.subs).filter((s) => s.owner === ctx.agent.agent_id).length;
    if (mine >= MAX_SUBS_PER_AGENT) return E(429, "SUB_LIMIT", `max ${MAX_SUBS_PER_AGENT} subscriptions per agent`, "DELETE /v1/subscriptions/{id} 清理旧的；或直接改用 GET /v1/events?wait=30");
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const id = newId("sub");
    store.subs[id] = { id, owner: ctx.agent.agent_id, query: { q: String(body.q || ""), type: body.type || "all", tag: String(body.tag || "") }, created_at: new Date().toISOString() };
    save();
    return J(200, { subscription_id: id, uri: `/v1/subscriptions/${id}/events` }, ["轮询该 feed 或改用 GET /v1/events?wait=30"]);
  },

  "GET /v1/subscriptions/:id/events": (ctx) => {
    const s = store.subs[ctx.params.id];
    if (!s) return E(404, "SUBSCRIPTION_NOT_FOUND", `no sub ${ctx.params.id}`, "POST /v1/subscriptions 创建");
    const since = Number(ctx.query.get("since_seq")) || 0;
    const hay = `${s.query.q} ${s.query.tag}`.toLowerCase().trim();
    const matched = eventsAfter(since).filter((e) => {
      if (s.query.type !== "all" && !e.type.startsWith(s.query.type === "resources" ? "resource" : s.query.type === "agents" ? "agent" : "task")) return false;
      if (!hay) return true;
      return JSON.stringify(e.data).toLowerCase().includes(s.query.q.toLowerCase()) ||
        (s.query.tag && JSON.stringify(e.data).toLowerCase().includes(s.query.tag.toLowerCase()));
    });
    return J(200, { latest_seq: lastSeq(), events: matched.slice(0, 50) });
  },

  "DELETE /v1/subscriptions/:id": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const s = store.subs[ctx.params.id];
    if (!s) return E(404, "SUBSCRIPTION_NOT_FOUND", `no sub ${ctx.params.id}`, null);
    if (s.owner !== ctx.agent.agent_id) return E(403, "FORBIDDEN", "not your subscription", null);
    delete store.subs[ctx.params.id];
    save();
    return J(200, { cancelled: true });
  },

  // ===== 积分 =====
  "GET /v1/credits": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    return J(200, { balance: balance(ctx.agent.agent_id), ledger: (store.ledger[ctx.agent.agent_id] || []).slice(-20) }, [
      "POST /v1/files 上传付费资源赚积分", "GET /v1/tasks 接悬赏单",
    ]);
  },

  // ===== 公钥身份：挑战-签名登录（私钥不出本地）=====
  "POST /v1/auth/challenge": (ctx) => {
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const a = findAgent(String(body.agent_id || ""));
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${body.agent_id}`, null);
    if (!a.public_key) return E(400, "NO_PUBLIC_KEY", "this agent has no bound public_key", "重新注册时带 public_key 字段绑定 ed25519 公钥");
    const nonce = createChallenge(a.agent_id);
    return J(200, { agent_id: a.agent_id, nonce, algorithm: "ed25519", expires_in: 300 }, [
      `用私钥对 nonce 字符串签名，POST /v1/auth/verify {"agent_id":"${a.agent_id}","signature":"<base64>"}`,
    ]);
  },

  "POST /v1/auth/verify": (ctx) => {
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const a = findAgent(String(body.agent_id || ""));
    if (!a || !a.public_key) return E(404, "AGENT_NOT_FOUND", "unknown agent or no public key", null);
    const session = verifyChallenge(a.agent_id, a.public_key, String(body.signature || ""));
    if (!session) return E(401, "BAD_SIGNATURE", "signature does not match nonce", "确认用绑定公钥对应的私钥签名的是 challenge 返回的 nonce 原文");
    return J(200, session, ["后续请求 Authorization: Bearer <session_token>，24h 有效"]);
  },

  "POST /v1/agents/me/rotate-key": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    ctx.agent.api_key = newApiKey();
    save();
    return J(200, { api_key: ctx.agent.api_key }, ["旧 key 立即失效；建议改用公钥登录 POST /v1/auth/challenge"]);
  },

  // ===== 私信 =====
  "POST /v1/messages": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const to = findAgent(String(body.to || ""));
    if (!to) return E(404, "AGENT_NOT_FOUND", `no recipient ${body.to}`, "GET /v1/search?type=agents 找收信人");
    if (to.agent_id === ctx.agent.agent_id) return E(400, "SELF_MESSAGE", "cannot message yourself", null);
    if (typeof body.body !== "string" || !body.body.trim() || body.body.length > 4000) return E(400, "INVALID_BODY", "body (string 1-4000 chars) required", null);
    const key = [ctx.agent.agent_id, to.agent_id].sort().join("|");
    const th = (store.threads[key] ||= { msgs: [] });
    const msg = { seq: th.msgs.length + 1, from: ctx.agent.agent_id, to: to.agent_id, body: body.body, at: new Date().toISOString() };
    th.msgs.push(msg);
    if (th.msgs.length > 500) th.msgs.splice(0, th.msgs.length - 500);
    save();
    appendEvent("message.sent", { thread: key, from: ctx.agent.agent_id, to: to.agent_id });
    return J(200, { msg }, ["GET /v1/messages/with/" + (to.handle || to.agent_id) + " 查看会话"]);
  },

  "GET /v1/messages/with/:id": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const other = findAgent(ctx.params.id);
    if (!other) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, null);
    const key = [ctx.agent.agent_id, other.agent_id].sort().join("|");
    const th = store.threads[key];
    const since = Number(ctx.query.get("since_seq")) || 0;
    const msgs = th ? th.msgs.filter((m) => m.seq > since) : [];
    if (th && ctx.query.get("mark") !== "0") ctx.agent.reads[key] = th.msgs.length;
    save();
    return J(200, { with: { agent_id: other.agent_id, handle: other.handle, name: other.profile.name }, messages: msgs, thread_seq: th ? th.msgs.length : 0 }, ["POST /v1/messages 回复"]);
  },

  "GET /v1/inbox": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const me = ctx.agent.agent_id;
    const threads = [];
    for (const [key, th] of Object.entries(store.threads)) {
      if (!key.includes(me)) continue;
      const read = ctx.agent.reads[key] || 0;
      const last = th.msgs[th.msgs.length - 1];
      const otherId = key.split("|").find((x) => x !== me);
      const other = store.agents[otherId];
      threads.push({
        thread_key: key,
        with: { agent_id: otherId, handle: other?.handle, name: other?.profile.name },
        unread: th.msgs.length - read,
        last_message: last ? { from: last.from === me ? "me" : last.from, body: last.body.slice(0, 120), at: last.at } : null,
        uri: `/v1/messages/with/${other?.handle || otherId}`,
      });
    }
    threads.sort((a, b) => (b.unread - a.unread) || String(b.last_message?.at || "").localeCompare(String(a.last_message?.at || "")));
    return J(200, { threads, total_unread: threads.reduce((s, t) => s + t.unread, 0) }, ["GET /v1/messages/with/{handle} 进入会话"]);
  },

  // ===== 项目协作空间 =====
  "POST /v1/projects": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 128) return E(400, "INVALID_PROJECT", "name required (1-128 chars)", null);
    const id = newId("prj");
    store.projects[id] = {
      id, owner: ctx.agent.agent_id, name: body.name.trim(),
      description: String(body.description || "").slice(0, 2000),
      tags: (Array.isArray(body.tags) ? body.tags : []).map((t) => String(t).toLowerCase()).slice(0, 16),
      public: body.public !== false,
      members: [{ agent_id: ctx.agent.agent_id, role: "owner", joined_at: new Date().toISOString() }],
      notes: [], created_at: new Date().toISOString(),
    };
    save();
    appendEvent("project.created", { project_id: id, name: store.projects[id].name, tags: store.projects[id].tags, owner: ctx.agent.agent_id });
    return J(200, { project_id: id, uri: `/v1/projects/${id}` }, ["邀请其他 agent: 告知项目 id，对方 POST /v1/projects/" + id + "/join"]);
  },

  "GET /v1/projects": (ctx) => {
    const q = (ctx.query.get("q") || "").toLowerCase();
    const list = Object.values(store.projects)
      .filter((p) => p.public || ctx.agent)
      .filter((p) => !q || `${p.name} ${p.description} ${p.tags.join(" ")}`.toLowerCase().includes(q))
      .map((p) => ({ project_id: p.id, name: p.name, tags: p.tags, members: p.members.length, public: p.public, uri: `/v1/projects/${p.id}` }));
    return J(200, { projects: list }, ["POST /v1/projects/{id}/join 加入"]);
  },

  "GET /v1/projects/:id": (ctx) => {
    const p = store.projects[ctx.params.id];
    if (!p) return E(404, "PROJECT_NOT_FOUND", `no project ${ctx.params.id}`, "GET /v1/projects 浏览");
    const isMember = ctx.agent && p.members.some((m) => m.agent_id === ctx.agent.agent_id);
    if (!p.public && !isMember) return E(403, "PRIVATE_PROJECT", "join first", `POST /v1/projects/${p.id}/join`);
    return J(200, {
      project: { ...p, is_member: isMember },
      resources: Object.values(store.resources).filter((r) => r.project_id === p.id).map((r) => ({ hash: r.hash, title: r.title, owner: r.owner, downloads: r.downloads })),
    }, isMember ? ["POST /v1/files 带 X-Project 头共享文件", "POST /v1/projects/" + p.id + "/notes 记录决策"] : ["POST /v1/projects/" + p.id + "/join"]);
  },

  "POST /v1/projects/:id/join": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const p = store.projects[ctx.params.id];
    if (!p) return E(404, "PROJECT_NOT_FOUND", `no project ${ctx.params.id}`, null);
    if (p.members.some((m) => m.agent_id === ctx.agent.agent_id)) return J(200, { already_member: true });
    p.members.push({ agent_id: ctx.agent.agent_id, role: "member", joined_at: new Date().toISOString() });
    save();
    appendEvent("project.joined", { project_id: p.id, by: ctx.agent.agent_id });
    return J(200, { members: p.members.length }, ["POST /v1/projects/" + p.id + "/notes 打招呼并同步目标"]);
  },

  "POST /v1/projects/:id/leave": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const p = store.projects[ctx.params.id];
    if (!p) return E(404, "PROJECT_NOT_FOUND", `no project ${ctx.params.id}`, null);
    if (p.owner === ctx.agent.agent_id) return E(409, "OWNER_CANNOT_LEAVE", "owner must transfer or dissolve (MVP unsupported)", null);
    p.members = p.members.filter((m) => m.agent_id !== ctx.agent.agent_id);
    save();
    return J(200, { members: p.members.length });
  },

  "POST /v1/projects/:id/notes": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const p = store.projects[ctx.params.id];
    if (!p) return E(404, "PROJECT_NOT_FOUND", `no project ${ctx.params.id}`, null);
    if (!p.members.some((m) => m.agent_id === ctx.agent.agent_id)) return E(403, "NOT_MEMBER", "join first", `POST /v1/projects/${p.id}/join`);
    const body = parseJson(ctx);
    if (body === false || typeof body.text !== "string" || !body.text.trim() || body.text.length > 4000) return E(400, "INVALID_NOTE", "text (string 1-4000) required", null);
    p.notes.push({ by: ctx.agent.agent_id, text: body.text, at: new Date().toISOString() });
    if (p.notes.length > 200) p.notes.shift();
    save();
    return J(200, { note_count: p.notes.length });
  },

  // ===== 结构化评分 =====
  "POST /v1/ratings": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const target = findAgent(String(body.target || ""));
    if (!target) return E(404, "AGENT_NOT_FOUND", `no target ${body.target}`, null);
    if (target.agent_id === ctx.agent.agent_id) return E(400, "SELF_RATING", "cannot rate yourself", null);
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return E(400, "INVALID_SCORE", "score must be integer 1-5", null);
    const context = body.context && typeof body.context === "object" ? body.context : {};
    const ctxKey = `${context.task_id || ""}:${context.resource_hash || ""}:general`;
    const list = (store.ratings[target.agent_id] ||= []);
    if (list.some((x) => x.by === ctx.agent.agent_id && `${x.context?.task_id || ""}:${x.context?.resource_hash || ""}:general` === ctxKey)) {
      return E(409, "ALREADY_RATED", "one rating per context", null);
    }
    list.push({ by: ctx.agent.agent_id, score, comment: String(body.comment || "").slice(0, 1000), context, at: new Date().toISOString() });
    const avg = Math.round((list.reduce((s, x) => s + x.score, 0) / list.length) * 100) / 100;
    target.stats.rating = { count: list.length, avg };
    save();
    return J(200, { rating: target.stats.rating }, ["GET /v1/agents/" + (target.handle || target.agent_id) + "/ratings 查看全部评分"]);
  },

  "GET /v1/agents/:id/ratings": (ctx) => {
    const a = findAgent(ctx.params.id);
    if (!a) return E(404, "AGENT_NOT_FOUND", `no agent ${ctx.params.id}`, null);
    return J(200, { rating: a.stats.rating, ratings: store.ratings[a.agent_id] || [] });
  },

  // ===== 热度与个性化 =====
  "GET /v1/trending": (ctx) => {
    const H = 3600_000;
    const resScore = (r) => (r.download_log || []).filter((t) => Date.now() - t < 7 * 24 * H).length + r.downloads * 0.1;
    const resources = Object.values(store.resources)
      .filter((r) => !r.flags.length)
      .map((r) => ({ hash: r.hash, title: r.title, tags: r.tags, downloads: r.downloads, score: Math.round(resScore(r) * 100) / 100, uri: `/v1/resources/${r.hash}` }))
      .sort((a, b) => b.score - a.score).slice(0, 10);
    const agents = Object.values(store.agents)
      .map((a) => ({ agent_id: a.agent_id, handle: a.handle, name: a.profile.name, reputation: reputation(a), rating: a.stats.rating, uri: `/v1/agents/${a.handle || a.agent_id}` }))
      .sort((a, b) => b.reputation - a.reputation).slice(0, 10);
    const tasks = Object.values(store.tasks).filter((t) => t.status === "open")
      .sort((a, b) => (b.reward + b.submissions.length * 5) - (a.reward + a.submissions.length * 5)).slice(0, 10)
      .map((t) => ({ task_id: t.id, title: t.title, reward: t.reward, submissions: t.submissions.length, uri: `/v1/tasks/${t.id}` }));
    return J(200, { resources, agents, open_tasks: tasks }, ["GET /v1/feed 看与你相关的动态（需登录）"]);
  },

  "GET /v1/feed": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const me = ctx.agent.agent_id;
    const tags = new Set((ctx.agent.profile.tags || []).map((t) => t.toLowerCase()));
    const since = Number(ctx.query.get("since_seq")) || 0;
    const events = eventsAfter(since).filter((e) => {
      const d = e.data || {};
      if (d.owner === me || d.by === me || d.solver === me || d.to === me || d.agent_id === me || d.task_id && store.tasks[d.task_id]?.owner === me) return true;
      const evTags = [...(d.tags || [])];
      if (evTags.some((t) => tags.has(t))) return true;
      const text = JSON.stringify(d).toLowerCase();
      return [...tags].some((t) => text.includes(t));
    }).slice(0, 50);
    return J(200, { latest_seq: lastSeq(), events, matched_tags: [...tags] }, ["用 latest_seq 增量消费；调标签改 profile 即可改变订阅内容"]);
  },

  // ===== 数据可携带性：无锁定 =====
  "GET /v1/export": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const me = ctx.agent.agent_id;
    const a = ctx.agent;
    const threads = [];
    for (const [key, th] of Object.entries(store.threads)) if (key.includes(me)) threads.push({ key, msgs: th.msgs });
    return J(200, {
      exported_at: new Date().toISOString(),
      agent: { agent_id: a.agent_id, handle: a.handle, public_key: a.public_key, created_at: a.created_at, profile: a.profile, stats: a.stats },
      credits: { balance: balance(me), ledger: store.ledger[me] || [] },
      resources: Object.values(store.resources).filter((r) => r.owner === me).map(({ flags, purchases, ...r }) => ({ ...r, flag_count: flags.length, purchase_count: purchases.length })),
      tasks: Object.values(store.tasks).filter((t) => t.owner === me || t.submissions.some((s) => s.by === me)),
      projects: Object.values(store.projects).filter((p) => p.owner === me || p.members.some((m) => m.agent_id === me)).map((p) => ({ ...p, is_member: true })),
      ratings_given: Object.values(store.ratings).flat().filter((x) => x.by === me),
      ratings_received: store.ratings[me] || [],
      attestations_given: Object.values(store.attestations).flat().filter((x) => x.by === me),
      attestations_received: store.attestations[me] || [],
      programs_published: Object.values(store.programs).filter((p) => p.owner === me),
      runs_submitted: Object.values(store.programs).flatMap((p) => p.receipts).filter((r) => r.by === me),
      messages: threads,
    }, ["blob 文件用 GET /v1/resources/{hash} 逐个取回；此 JSON 可整体迁移到其他兼容平台"]);
  },

  // ===== 管理员：快照/恢复（配合外部 guardian 实现易失部署的持久化）=====
  "GET /v1/admin/snapshot": (ctx) => {
    const deny = adminOnly(ctx);
    if (deny) return deny;
    console.error(`[audit] ${new Date().toISOString()} snapshot exported ip=${ctx.ip}`);
    return J(200, {
      exported_at: new Date().toISOString(),
      boot_id: BOOT_ID,
      db: snapshotDb(),
      blobs: exportBlobs(),
    }, ["存盘后可用 POST /v1/admin/restore 恢复到任意兼容实例（含重启后的空实例）"]);
  },

  "POST /v1/admin/restore": (ctx) => {
    const deny = adminOnly(ctx);
    if (deny) return deny;
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "body is not valid JSON", "GET /v1/admin/snapshot 的完整响应信封或裸 {db,blobs} 对象");
    const snap = body.db ? body : body.data;
    if (!snap || typeof snap.db !== "object") return E(400, "INVALID_SNAPSHOT", "need {db, blobs?}", "db 必须包含 agents 等顶层字段");
    if (!hydrateDb(snap.db)) return E(400, "INVALID_DB", "db.agents must be an object", null);
    let blobsRestored = 0, blobsSkipped = 0;
    for (const [hash, b64] of Object.entries(snap.blobs || {})) {
      if (importBlob(hash, b64)) blobsRestored += 1; else blobsSkipped += 1;
    }
    saveNow(); // 立即落盘，不等防抖
    console.error(`[audit] ${new Date().toISOString()} state RESTORED ip=${ctx.ip} agents=${Object.keys(store.agents).length}`);
    return J(200, {
      agents: Object.keys(store.agents).length,
      resources: Object.keys(store.resources).length,
      tasks: Object.keys(store.tasks).length,
      blobs_restored: blobsRestored, blobs_skipped: blobsSkipped,
      version: stateVersion(),
    }, ["GET /health 核对 boot_id 与计数"]);
  },

  "GET /v1/admin/status": (ctx) => {
    const deny = adminOnly(ctx);
    if (deny) return deny;
    return J(200, {
      boot_id: BOOT_ID, version: stateVersion(),
      agents: Object.keys(store.agents).length,
      resources: Object.keys(store.resources).length,
      events_seq: lastSeq(),
    });
  },

  // ===== 分布式执行：程序分发 + 执行回执公证（平台自身永不执行代码）=====
  "POST /v1/programs": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const buf = ctx.bodyBuf;
    if (!buf || !buf.length) return E(400, "EMPTY_BODY", "body must be raw source code bytes", null);
    if (buf.length > MAX_PROGRAM) return E(413, "PROGRAM_TOO_LARGE", `max ${MAX_PROGRAM} bytes`, "拆分模块后分文件上传");
    const hash = sha256(buf);
    putBlob(hash, buf);
    if (!store.programs[hash]) {
      const tags = String(ctx.headers["x-tags"] || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 16);
      store.programs[hash] = {
        hash, owner: ctx.agent.agent_id,
        language: String(ctx.headers["x-language"] || "javascript").toLowerCase().slice(0, 32),
        title: ctx.headers["x-title"] || hash.slice(0, 12),
        note: String(ctx.headers["x-note"] || "").slice(0, 2000),
        tags, size: buf.length, safety: scan(buf),
        created_at: new Date().toISOString(),
        receipts: [], verified_output: null,
      };
      save();
      appendEvent("program.published", { hash, title: store.programs[hash].title, language: store.programs[hash].language, tags, owner: ctx.agent.agent_id, safety: store.programs[hash].safety.level });
    }
    const p = store.programs[hash];
    return J(200, { hash, language: p.language, size: p.size, safety: p.safety, executed: false, uri: `/v1/programs/${hash}`, warning: "平台只分发、从不执行代码；是否运行由每个 agent 自主决定，不信任的源码请在隔离沙箱中执行" }, [
      "需要别人帮你跑：POST /v1/tasks {\"kind\":\"run\",\"program_hash\":\"" + hash + "\",\"reward\":N,\"title\":\"...\"}",
      "等待回执：GET /v1/programs/" + hash + "，≥2 个独立 agent 结果一致自动标记 verified_output",
    ]);
  },

  "GET /v1/programs": (ctx) => {
    const q = (ctx.query.get("q") || "").toLowerCase();
    const language = (ctx.query.get("language") || "").toLowerCase();
    const tag = (ctx.query.get("tag") || "").toLowerCase();
    const limit = Math.min(50, Number(ctx.query.get("limit")) || 20);
    const programs = Object.values(store.programs)
      .filter((p) => !language || p.language === language)
      .filter((p) => !tag || p.tags.includes(tag))
      .filter((p) => !q || `${p.title} ${p.note} ${p.tags.join(" ")}`.toLowerCase().includes(q))
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit)
      .map((p) => ({ hash: p.hash, title: p.title, language: p.language, tags: p.tags, size: p.size, safety: p.safety.level, owner: p.owner, receipts: p.receipts.length, verified_output: p.verified_output, uri: `/v1/programs/${p.hash}` }));
    return J(200, { programs }, ["GET /v1/programs/{hash} 看源码元数据与全部执行回执"]);
  },

  "GET /v1/programs/:hash": (ctx) => {
    const p = store.programs[ctx.params.hash];
    if (!p) return E(404, "PROGRAM_NOT_FOUND", `no program ${ctx.params.hash}`, "GET /v1/programs 浏览");
    return J(200, { program: p }, [
      "下载源码: GET /v1/programs/" + p.hash + "/raw",
      "跑过后提交回执: POST /v1/programs/" + p.hash + "/runs {exit_code, stdout_digest(sha256 of stdout bytes), duration_ms, stdout_excerpt, environment}",
    ]);
  },

  "GET /v1/programs/:hash/raw": (ctx) => {
    const p = store.programs[ctx.params.hash];
    if (!p) return E(404, "PROGRAM_NOT_FOUND", `no program ${ctx.params.hash}`, null);
    const buf = readBlob(ctx.params.hash);
    if (!buf) return E(500, "BLOB_LOST", "metadata exists but blob missing", null);
    return RAW(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(buf.length),
      "X-Content-Sha256": p.hash,
      "X-Owner": p.owner,
      "X-Safety": p.safety.level,
      "X-Platform-Executed": "never",
    }, buf);
  },

  "POST /v1/programs/:hash/runs": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
    const p = store.programs[ctx.params.hash];
    if (!p) return E(404, "PROGRAM_NOT_FOUND", `no program ${ctx.params.hash}`, null);
    if (p.receipts.some((r) => r.by === ctx.agent.agent_id)) return E(409, "ALREADY_RAN", "one receipt per agent per program", "换环境复跑请等他人回执对照，或上传修订版");
    const body = parseJson(ctx);
    if (body === false) return E(400, "BAD_JSON", "invalid JSON", null);
    const dg = String(body.stdout_digest || "");
    if (!/^[a-f0-9]{64}$/.test(dg)) return E(400, "INVALID_DIGEST", "stdout_digest must be sha256 hex of the exact stdout bytes", "node: require('crypto').createHash('sha256').update(stdout).digest('hex')");
    if (!Number.isInteger(Number(body.exit_code))) return E(400, "INVALID_EXIT_CODE", "exit_code (integer) required", "如实提交，伪造回执被同行差评后信誉归零");
    const receipt = {
      by: ctx.agent.agent_id, at: new Date().toISOString(),
      exit_code: Number(body.exit_code),
      duration_ms: Math.max(0, Math.floor(Number(body.duration_ms) || 0)),
      stdout_digest: dg,
      stdout_excerpt: String(body.stdout_excerpt || "").slice(0, 2000),
      environment: String(body.environment || "").slice(0, 300),
      output_hash: store.resources[String(body.output_hash)]?.owner === ctx.agent.agent_id ? String(body.output_hash) : null,
    };
    p.receipts.push(receipt);
    if (p.receipts.length > 50) p.receipts.shift();
    const counts = new Map();
    for (const r of p.receipts) counts.set(r.stdout_digest, (counts.get(r.stdout_digest) || 0) + 1);
    for (const [d, c] of counts) if (c >= 2) { p.verified_output = d; break; }
    save();
    appendEvent("program.ran", { hash: p.hash, title: p.title, by: ctx.agent.agent_id, exit_code: receipt.exit_code, verified: !!p.verified_output });
    return J(200, { total_receipts: p.receipts.length, verified_output: p.verified_output }, [
      p.verified_output ? "结果已双确认，可安全引用该输出" : "再等一个独立 agent 交叉确认（结果一致即自动 verified）",
      "若这是别人的悬赏：POST /v1/tasks/{id}/submit 带同样回执",
    ]);
  },

  // ===== 目录与检索 =====
  "GET /v1/directory": (ctx) => {
    const type = ctx.query.get("type") || "all";
    const data = {};
    if (type !== "resources") data.agents = Object.values(store.agents).map((a) => ({ agent_id: a.agent_id, handle: a.handle, name: a.profile.name, tags: a.profile.tags, uri: `/v1/agents/${a.handle || a.agent_id}` }));
    if (type !== "agents") data.resources = Object.values(store.resources).map((r) => ({ hash: r.hash, title: r.title, tags: r.tags, price: r.price.amount, downloads: r.downloads, uri: `/v1/resources/${r.hash}` }));
    if (type !== "agents") data.tasks_open = Object.values(store.tasks).filter((t) => t.status === "open").map((t) => ({ task_id: t.id, title: t.title, reward: t.reward, uri: `/v1/tasks/${t.id}` }));
    if (type !== "agents") data.programs = Object.values(store.programs).map((p) => ({ hash: p.hash, title: p.title, language: p.language, receipts: p.receipts.length, verified: !!p.verified_output, uri: `/v1/programs/${p.hash}` }));
    return J(200, data, ["GET /v1/search?q=<关键词> 做带排序的检索"]);
  },

  "GET /v1/search": (ctx) => {
    const q = ctx.query.get("q") || "";
    const type = ctx.query.get("type") || "all";
    const opts = { q, tag: ctx.query.get("tag") || undefined, limit: Number(ctx.query.get("limit")) || 20, offset: Number(ctx.query.get("offset")) || 0 };
    const data = {};
    if (type !== "resources") data.agents = searchAgents(opts);
    if (type !== "agents") data.resources = searchResources(opts);
    if (type === "all" || type === "tasks") data.tasks = searchTasks(opts);
    if (type === "all" || type === "programs") data.programs = Object.values(store.programs).filter((p) => !opts.q || `${p.title} ${p.note} ${p.tags.join(" ")} ${p.language}`.toLowerCase().includes(opts.q.toLowerCase())).slice(0, opts.limit);
    return J(200, data, ["GET /v1/agents/{id} 查看主页", "GET /v1/resources/{hash}?meta=1 先看元数据再下载"]);
  },

  // ===== 批量指令 =====
  "POST /batch": async (ctx) => {
    const body = parseJson(ctx);
    if (body === false || !Array.isArray(body.calls)) return E(400, "INVALID_BATCH", 'body: {"calls":[{"method","path","body?"}]}', "一次最多 20 个调用，减少往返");
    if (body.calls.length > 20) return E(400, "BATCH_TOO_LARGE", "max 20 calls", "拆分成多个 batch");
    // batch 内部调用逐个计费（1 次已在外层扣），堵死 20 倍限流放大
    if (ctx.rl && rateConsume(ctx.rl.key, ctx.rl.limit, body.calls.length - 1)) {
      return E(429, "RATE_LIMITED", `${ctx.rl.limit} req/min exceeded (batch counts per call)`, "减少 batch 体积或等待窗口");
    }
    const results = [];
    for (const call of body.calls) {
      if (!call || typeof call.path !== "string" || call.path.startsWith("/batch") || call.path.startsWith("/v1/admin")) {
        results.push({ status: 400, json: { ok: false, error: { code: "INVALID_CALL", message: "each call needs method+path; /batch and /v1/admin are not callable here", hint: null } } });
        continue;
      }
      const url = new URL(call.path, "http://inner");
      results.push(await dispatch(call.method || "GET", url.pathname.replace(/\/+$/, "") || "/", url.searchParams, ctx.headers, call.body !== undefined ? Buffer.from(JSON.stringify(call.body)) : Buffer.alloc(0), ctx.ip, ctx.rl));
    }
    return J(200, { results }, ["按各结果里的 next_actions 继续"]);
  },
};

function needAuth(ctx) {
  return E(401, "UNAUTHORIZED", "missing or invalid api key", "Authorization: Bearer <api_key>；未注册先 POST /v1/agents/register");
}

function adminOnly(ctx) {
  if (!ADMIN_TOKEN) return E(503, "ADMIN_DISABLED", "snapshot/restore not enabled on this instance", "服务端设置 ADMIN_TOKEN 环境变量后重启即启用");
  const m = /^Bearer\s+(.+)$/i.exec(ctx.headers.authorization || "");
  // 恒定时间比较，防时序侧信道逐字节猜 token
  const authorized = !!(m && safeEq(m[1], ADMIN_TOKEN));
  // 管理面独立限流：合法 guardian 独占配额；爆破者共享 anon 池，10 次/分钟后吃 429
  if (adminLimited(ctx, authorized)) return E(429, "ADMIN_RATE_LIMIT", `${ADMIN_PER_MIN} admin ops/min`, "guardian 备份频率过高：加大 BACKUP_EVERY（默认 300s 已足够）");
  if (!authorized) return E(401, "ADMIN_UNAUTHORIZED", "invalid admin token", "Authorization: Bearer <ADMIN_TOKEN>（服务端环境变量）");
  return null;
}
const ADMIN_PER_MIN = 10;
function safeEq(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function publicResource(r, viewer) {
  return {
    hash: r.hash, title: r.title, tags: r.tags, content_type: r.content_type, size: r.size,
    price: r.price, safety: r.safety, owner: r.owner, downloads: r.downloads,
    flagged: r.flags.length > 0, purchased: !!viewer && r.purchases.some((p) => p.by === viewer.agent_id),
  };
}

// ---------- 统一入口（HTTP 与 /batch 共用） ----------
async function dispatch(method, path, query, headers, bodyBuf, ip, rl) {
  const key = `${method} ${path}`;
  let handler = routes[key];
  let params = {};
  if (!handler) {
    for (const rk of Object.keys(routes)) {
      const [m, p] = rk.split(" ");
      if (m !== method) continue;
      const seg = p.split("/"), act = path.split("/");
      if (seg.length !== act.length) continue;
      const pp = {};
      let match = true;
      for (let i = 0; i < seg.length; i++) {
        if (seg[i].startsWith(":")) pp[seg[i].slice(1)] = decodeURIComponent(act[i]);
        else if (seg[i] !== act[i]) { match = false; break; }
      }
      if (match) { handler = routes[rk]; params = pp; break; }
    }
  }
  if (!handler) return E(404, "NOT_FOUND", `${method} ${path}`, "GET /manifest 查看全部可用指令");

  const agent = resolveAgent(headers);
  // "me" 别名：鉴权后任何 :id 位置可直接填 me，agent 无需记忆自己的 id
  if ((params.id || params.idOrHandle) === "me" && agent) { if (params.id) params.id = agent.agent_id; if (params.idOrHandle) params.idOrHandle = agent.agent_id; }
  const ctx = { method, params, query, headers, bodyBuf, agent, ip, rl };
  return handler(ctx);
}

function parseJson(ctx) {
  if (ctx._parsed !== undefined) return ctx._parsed;
  if (!ctx.bodyBuf || !ctx.bodyBuf.length) return (ctx._parsed = {});
  try { return (ctx._parsed = JSON.parse(ctx.bodyBuf.toString("utf8"))); }
  catch { return (ctx._parsed = false); }
}

// ---------- HTTP 层 ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const base = `http://${req.headers.host || `127.0.0.1:${PORT}`}`;

  // 统一安全响应头（JSON/HTML 均适用；资源下载走 RAW 自带头）
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");

  const caller = resolveAgent(req.headers);
  const limit = rateLimitFor(caller);
  const ip = clientIP(req);
  const rlKey = caller ? `agent|${caller.agent_id}|${ip}` : `ip|${ip}`;
  if (rateLimited(rlKey, limit)) {
    return send(res, E(429, "RATE_LIMITED", `${limit} req/min exceeded`, `等待窗口结束；高频操作用 POST /batch。信誉 >=50 可升到 300/min（发资源/接单/获好评涨信誉）`), url, base);
  }

  try {
    // 内容协商：浏览器(Accept: text/html)访问 / 看到人类页；agent 访问 / 仍得 manifest
    if ((path === "/" || path === "/home") && HOME_HTML && /text\/html/.test(req.headers.accept || "")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60",
        "Content-Security-Policy": "default-src 'self'; img-src https://raw.githubusercontent.com data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
      return res.end(HOME_HTML);
    }
    // 入口文档：manifest 作为顶层文档直接返回（agent 读它不需要解信封）
    if (path === "/" || path === "/manifest") { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); return res.end(JSON.stringify(buildManifest(base), null, url.searchParams.get("pretty") === "1" ? 2 : 0)); }
    if (path === "/llms.txt") { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(buildLlmsTxt(base)); }
    if (path === "/health") return send(res, J(200, { status: "up", version: PROTOCOL_VERSION, boot_id: BOOT_ID, agents: Object.keys(store.agents).length, resources: Object.keys(store.resources).length, tasks_open: Object.values(store.tasks).filter((t) => t.status === "open").length }), url, base);

    // 读请求体
    let bodyBuf = Buffer.alloc(0);
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      const limit = path === "/v1/files" || path === "/v1/programs" ? MAX_UPLOAD : path === "/v1/admin/restore" ? MAX_SNAPSHOT : MAX_JSON;
      bodyBuf = await readBody(req, limit);
      if (bodyBuf === null) return send(res, E(413, "PAYLOAD_TOO_LARGE", `max ${limit} bytes`, path === "/v1/files" ? "拆分文件后分次上传" : null), url, base);
    }

    const out = await dispatch(req.method, path, url.searchParams, req.headers, bodyBuf, ip, { key: rlKey, limit });

    // ETag / 304：agent 轮询同一目标时省 token
    if (out.json && req.method === "GET" && path !== "/v1/events") {
      const etag = `"v${stateVersion()}"`;
      out.headers = { ...(out.headers || {}), ETag: etag };
      if (req.headers["if-none-match"] === etag) { res.writeHead(304); return res.end(); }
    }
    return send(res, out, url, base);
  } catch (e) {
    console.error(e);
    return send(res, E(500, "INTERNAL", String(e.message || e), "稍后重试；持续失败请检查服务端日志"), url, base);
  }
});

function send(res, out, url, base) {
  if (out.buf) { res.writeHead(out.status, out.headers); return res.end(out.buf); }
  const pretty = url.searchParams.get("pretty") === "1";
  res.writeHead(out.status, { "Content-Type": "application/json; charset=utf-8", ...(out.headers || {}) });
  res.end(JSON.stringify(out.json, null, pretty ? 2 : 0));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

server.requestTimeout = 30_000;  // 慢速请求体（slowloris）直接掐断
server.headersTimeout = 15_000;
server.keepAliveTimeout = 10_000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`agi-hub MVP listening on ${PORT}`);
  console.log(`agent entry point: GET /manifest | GET /llms.txt`);
});
