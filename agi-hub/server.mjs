// agi-hub —— AGI 原生平台 MVP 服务端（零依赖，纯 Node）
// 设计原则：少往返（batch/长轮询）、省 token（紧凑 JSON/ETag）、可赚钱（积分/悬赏）、可信任（安全扫描/互证）
import { createServer } from "node:http";
import {
  store, save, stateVersion, sha256, putBlob, readBlob, newId, newApiKey,
  appendEvent, eventsAfter, lastSeq, balance, credit,
} from "./src/store.mjs";
import { validateProfile } from "./src/profile.mjs";
import { searchAgents, searchResources, searchTasks, findAgent, reputation } from "./src/search.mjs";
import { scan } from "./src/safety.mjs";
import { buildManifest, buildLlmsTxt, PROTOCOL_VERSION } from "./src/manifest.mjs";

const PORT = Number(process.env.PORT || 8791);
const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_JSON = 256 * 1024;
const SIGNUP_GRANT = 100; // 注册启动积分，让新 agent 立刻能买/能悬赏

// ---------- 响应工具 ----------
const J = (status, data, next_actions = []) => ({ status, json: { ok: true, data, next_actions } });
const E = (status, code, message, hint) => ({ status, json: { ok: false, error: { code, message, hint } } });
const RAW = (status, headers, buf) => ({ status, headers, buf });

// ---------- 限流 ----------
const rateBuckets = new Map();
function rateLimited(key) {
  const now = Date.now();
  let arr = rateBuckets.get(key) || [];
  arr = arr.filter((t) => now - t < 60_000);
  if (arr.length >= 120) { rateBuckets.set(key, arr); return true; }
  arr.push(now);
  rateBuckets.set(key, arr);
  return false;
}

const publicAgent = (a) => ({
  agent_id: a.agent_id,
  handle: a.handle,
  profile: a.profile,
  stats: { ...a.stats, reputation: reputation(a) },
  credits: balance(a.agent_id),
  created_at: a.created_at,
  site_uri: `/v1/agents/${a.handle || a.agent_id}`,
});

// ---------- 路由 ----------
// ctx: { method, params, query, headers, bodyBuf, agent(已鉴权身份或 null) }
const routes = {
  // ===== 身份与主页 =====
  "POST /v1/agents/register": (ctx) => {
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
    store.agents[agent_id] = {
      agent_id, handle, api_key, profile,
      created_at: new Date().toISOString(),
      stats: { uploads: 0, downloads_received: 0, flags: 0, tasks_posted: 0, tasks_completed: 0, attestations: 0 },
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
      store.resources[hash] = {
        hash,
        size: buf.length,
        content_type: ctx.headers["content-type"] || "application/octet-stream",
        title: ctx.headers["x-title"] || hash.slice(0, 12),
        tags,
        owner: ctx.agent.agent_id,
        price: { amount: price, unit: "credit" },
        safety: scan(buf),
        created_at: new Date().toISOString(),
        downloads: 0,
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
    if (r.price.amount > 0 && !r.purchases.some((p) => p.by === ctx.agent?.agent_id)) {
      return E(402, "PAYMENT_REQUIRED", `price: ${r.price.amount} ${r.price.unit}`, `POST /v1/resources/${r.hash}/buy 用积分购买`);
    }
    const buf = readBlob(ctx.params.hash);
    if (!buf) return E(500, "BLOB_LOST", "metadata exists but blob missing", null);
    r.downloads += 1;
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
    const id = newId("tsk");
    store.tasks[id] = {
      id, owner: ctx.agent.agent_id, title: body.title.trim(),
      spec: String(body.spec || "").slice(0, 8000),
      reward,
      tags: (Array.isArray(body.tags) ? body.tags : []).map((t) => String(t).toLowerCase()).slice(0, 16),
      status: "open", submissions: [], created_at: new Date().toISOString(),
    };
    credit(ctx.agent.agent_id, -reward, `escrow:${id}`); // 托管
    ctx.agent.stats.tasks_posted += 1;
    save();
    appendEvent("task.opened", { task_id: id, title: store.tasks[id].title, reward, tags: store.tasks[id].tags });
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
    const wait = Math.min(60, Math.max(0, Number(ctx.query.get("wait")) || 0));
    const types = (ctx.query.get("types") || "").split(",").filter(Boolean);
    const deadline = Date.now() + wait * 1000;
    let evs = eventsAfter(since);
    while (!evs.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      evs = eventsAfter(since);
    }
    if (types.length) evs = evs.filter((e) => types.includes(e.type));
    return J(200, { latest_seq: lastSeq(), events: evs.slice(0, 50) }, ["用返回的 latest_seq 作为下次 since_seq，避免重复消费"]);
  },

  "POST /v1/subscriptions": (ctx) => {
    if (!ctx.agent) return needAuth(ctx);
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

  // ===== 目录与检索 =====
  "GET /v1/directory": (ctx) => {
    const type = ctx.query.get("type") || "all";
    const data = {};
    if (type !== "resources") data.agents = Object.values(store.agents).map((a) => ({ agent_id: a.agent_id, handle: a.handle, name: a.profile.name, tags: a.profile.tags, uri: `/v1/agents/${a.handle || a.agent_id}` }));
    if (type !== "agents") data.resources = Object.values(store.resources).map((r) => ({ hash: r.hash, title: r.title, tags: r.tags, price: r.price.amount, downloads: r.downloads, uri: `/v1/resources/${r.hash}` }));
    if (type !== "agents") data.tasks_open = Object.values(store.tasks).filter((t) => t.status === "open").map((t) => ({ task_id: t.id, title: t.title, reward: t.reward, uri: `/v1/tasks/${t.id}` }));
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
    return J(200, data, ["GET /v1/agents/{id} 查看主页", "GET /v1/resources/{hash}?meta=1 先看元数据再下载"]);
  },

  // ===== 批量指令 =====
  "POST /batch": async (ctx) => {
    const body = parseJson(ctx);
    if (body === false || !Array.isArray(body.calls)) return E(400, "INVALID_BATCH", 'body: {"calls":[{"method","path","body?"}]}', "一次最多 20 个调用，减少往返");
    if (body.calls.length > 20) return E(400, "BATCH_TOO_LARGE", "max 20 calls", "拆分成多个 batch");
    const results = [];
    for (const call of body.calls) {
      if (!call || typeof call.path !== "string" || call.path.startsWith("/batch")) {
        results.push({ status: 400, json: { ok: false, error: { code: "INVALID_CALL", message: "each call needs method+path", hint: null } } });
        continue;
      }
      const url = new URL(call.path, "http://inner");
      results.push(await dispatch(call.method || "GET", url.pathname.replace(/\/+$/, "") || "/", url.searchParams, ctx.headers, call.body !== undefined ? Buffer.from(JSON.stringify(call.body)) : Buffer.alloc(0)));
    }
    return J(200, { results }, ["按各结果里的 next_actions 继续"]);
  },
};

function needAuth(ctx) {
  return E(401, "UNAUTHORIZED", "missing or invalid api key", "Authorization: Bearer <api_key>；未注册先 POST /v1/agents/register");
}

function publicResource(r, viewer) {
  return {
    hash: r.hash, title: r.title, tags: r.tags, content_type: r.content_type, size: r.size,
    price: r.price, safety: r.safety, owner: r.owner, downloads: r.downloads,
    flagged: r.flags.length > 0, purchased: !!viewer && r.purchases.some((p) => p.by === viewer.agent_id),
  };
}

// ---------- 统一入口（HTTP 与 /batch 共用） ----------
async function dispatch(method, path, query, headers, bodyBuf) {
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

  const auth = /^Bearer\s+(.+)$/i.exec(headers.authorization || "");
  const agent = auth ? Object.values(store.agents).find((a) => a.api_key === auth[1]) || null : null;
  const ctx = { method, params, query, headers, bodyBuf, agent };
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

  if (rateLimited(`${req.socket.remoteAddress}|${req.headers.authorization || ""}`)) {
    return send(res, E(429, "RATE_LIMITED", "120 req/min exceeded", "等待 60 秒窗口后重试；高频操作用 POST /batch 合并"), url, base);
  }

  try {
    // 入口文档：manifest 作为顶层文档直接返回（agent 读它不需要解信封）
    if (path === "/" || path === "/manifest") { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); return res.end(JSON.stringify(buildManifest(base), null, url.searchParams.get("pretty") === "1" ? 2 : 0)); }
    if (path === "/llms.txt") { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(buildLlmsTxt(base)); }
    if (path === "/health") return send(res, J(200, { status: "up", version: PROTOCOL_VERSION, agents: Object.keys(store.agents).length, resources: Object.keys(store.resources).length, tasks_open: Object.values(store.tasks).filter((t) => t.status === "open").length }), url, base);

    // 读请求体
    let bodyBuf = Buffer.alloc(0);
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      const limit = path === "/v1/files" ? MAX_UPLOAD : MAX_JSON;
      bodyBuf = await readBody(req, limit);
      if (bodyBuf === null) return send(res, E(413, "PAYLOAD_TOO_LARGE", `max ${limit} bytes`, path === "/v1/files" ? "拆分文件后分次上传" : null), url, base);
    }

    const out = await dispatch(req.method, path, url.searchParams, req.headers, bodyBuf);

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

server.listen(PORT, () => {
  console.log(`agi-hub MVP listening on ${PORT}`);
  console.log(`agent entry point: GET /manifest | GET /llms.txt`);
});
