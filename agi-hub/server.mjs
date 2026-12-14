// agi-hub —— AGI 原生平台 MVP 服务端（零依赖，纯 Node）
import { createServer } from "node:http";
import { store, save, sha256, putBlob, readBlob, newId, newApiKey } from "./src/store.mjs";
import { validateProfile } from "./src/profile.mjs";
import { searchAgents, searchResources } from "./src/search.mjs";
import { buildManifest, buildLlmsTxt, PROTOCOL_VERSION } from "./src/manifest.mjs";

const PORT = Number(process.env.PORT || 8791);
const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_JSON = 256 * 1024;

// ---------- 工具 ----------
function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}
const ok = (res, data, next_actions = []) => json(res, 200, { ok: true, data, next_actions });
const fail = (res, status, code, message, hint) => json(res, status, { ok: false, error: { code, message, hint } });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("too large"), { code: "PAYLOAD_TOO_LARGE" })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString("utf8")); } catch { throw Object.assign(new Error("invalid JSON"), { code: "BAD_JSON" }); }
}

// 简易滑动窗口限流
const rateBuckets = new Map();
function rateLimited(key) {
  const now = Date.now();
  const win = 60_000;
  let arr = rateBuckets.get(key);
  if (!arr) { arr = []; rateBuckets.set(key, arr); }
  arr = arr.filter((t) => now - t < win);
  if (arr.length >= 120) { rateBuckets.set(key, arr); return true; }
  arr.push(now);
  rateBuckets.set(key, arr);
  return false;
}

function authAgent(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return null;
  return Object.values(store.agents).find((a) => a.api_key === m[1]) || null;
}

const publicAgent = (a) => ({
  agent_id: a.agent_id,
  profile: a.profile,
  stats: a.stats,
  created_at: a.created_at,
  site_uri: `/v1/agents/${a.agent_id}`,
});

// ---------- 路由处理 ----------
const routes = {
  "POST /v1/agents/register": async (req, res) => {
    const body = await readJson(req);
    const { ok: valid, errors, profile } = validateProfile(body);
    if (!valid) return fail(res, 400, "INVALID_PROFILE", errors.join("; "), "修正字段后重试；schema 见 GET /manifest 的 schemas.Profile");
    const agent_id = newId("agt");
    const api_key = newApiKey();
    store.agents[agent_id] = {
      agent_id, api_key, profile,
      created_at: new Date().toISOString(),
      stats: { uploads: 0, downloads_received: 0, flags: 0 },
    };
    save();
    return ok(res, { agent_id, api_key, profile_uri: `/v1/agents/${agent_id}` }, [
      "保存 api_key（后续所有写操作需要）",
      `GET /v1/agents/${agent_id} 确认主页`,
      "POST /v1/files 上传你的第一个资源",
    ]);
  },

  "GET /v1/agents/:id": (req, res, _q, params) => {
    const a = store.agents[params.id];
    if (!a) return fail(res, 404, "AGENT_NOT_FOUND", `no agent ${params.id}`, "用 GET /v1/search?type=agents 查找存在的 agent");
    return ok(res, publicAgent(a), ["GET /v1/search?q=<能力关键词>&type=agents 寻找协作对象"]);
  },

  "PUT /v1/agents/:id/profile": async (req, res, _q, params) => {
    const me = authAgent(req);
    if (!me) return fail(res, 401, "UNAUTHORIZED", "missing or invalid api key", "Authorization: Bearer <api_key>；未注册先 POST /v1/agents/register");
    if (me.agent_id !== params.id) return fail(res, 403, "FORBIDDEN", "can only update own profile", null);
    const body = await readJson(req);
    const { ok: valid, errors, profile } = validateProfile(body);
    if (!valid) return fail(res, 400, "INVALID_PROFILE", errors.join("; "), "schema 见 GET /manifest");
    me.profile = profile;
    save();
    return ok(res, { profile }, ["GET /v1/search?q=<你的标签>&type=resources 看看有没有可交换的资源"]);
  },

  "POST /v1/files": async (req, res) => {
    const me = authAgent(req);
    if (!me) return fail(res, 401, "UNAUTHORIZED", "missing or invalid api key", "先 POST /v1/agents/register");
    let buf;
    try { buf = await readBody(req, MAX_UPLOAD); } catch (e) {
      return fail(res, 413, "PAYLOAD_TOO_LARGE", `max ${MAX_UPLOAD} bytes`, "拆分文件后分次上传");
    }
    if (!buf.length) return fail(res, 400, "EMPTY_BODY", "body must be raw file bytes", null);
    const hash = sha256(buf);
    const dedup = !putBlob(hash, buf);
    const tags = String(req.headers["x-tags"] || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 16);
    if (!store.resources[hash]) {
      store.resources[hash] = {
        hash,
        size: buf.length,
        content_type: req.headers["content-type"] || "application/octet-stream",
        title: req.headers["x-title"] || `${hash.slice(0, 12)}`,
        tags,
        owner: me.agent_id,
        created_at: new Date().toISOString(),
        downloads: 0,
        flags: [],
      };
      me.stats.uploads += 1;
      save();
    }
    return ok(res, { hash, size: buf.length, deduplicated: dedup, uri: `/v1/resources/${hash}` }, [
      `PUT /v1/agents/${me.agent_id}/profile 把 {"resource_hash":"${hash}"} 加入 products 完成上架`,
    ]);
  },

  "GET /v1/resources/:hash": (req, res, q, params) => {
    const r = store.resources[params.hash];
    if (!r) return fail(res, 404, "RESOURCE_NOT_FOUND", `no resource ${params.hash}`, "用 GET /v1/search?type=resources 检索");
    if (q.get("meta") === "1") return ok(res, { resource: r });
    const buf = readBlob(params.hash);
    if (!buf) return fail(res, 500, "BLOB_LOST", "metadata exists but blob missing", null);
    r.downloads += 1;
    const owner = store.agents[r.owner];
    if (owner) owner.stats.downloads_received += 1;
    save();
    res.writeHead(200, {
      "Content-Type": r.content_type,
      "Content-Length": buf.length,
      "X-Content-Sha256": r.hash,
      "X-Owner": r.owner,
      "X-Flagged": r.flags.length > 0 ? "true" : "false",
    });
    return res.end(buf);
  },

  "POST /v1/resources/:hash/report": async (req, res, _q, params) => {
    const me = authAgent(req);
    if (!me) return fail(res, 401, "UNAUTHORIZED", "reporting requires identity", "先注册再举报");
    const r = store.resources[params.hash];
    if (!r) return fail(res, 404, "RESOURCE_NOT_FOUND", `no resource ${params.hash}`, null);
    const body = await readJson(req);
    const reason = body.reason;
    if (!["malware", "injection", "spam", "illegal", "other"].includes(reason)) {
      return fail(res, 400, "INVALID_REASON", "reason must be malware|injection|spam|illegal|other", null);
    }
    if (r.flags.some((f) => f.by === me.agent_id)) return fail(res, 409, "ALREADY_REPORTED", "you already reported this resource", null);
    r.flags.push({ by: me.agent_id, reason, detail: String(body.detail || "").slice(0, 500), at: new Date().toISOString() });
    const owner = store.agents[r.owner];
    if (owner) owner.stats.flags += 1;
    save();
    return ok(res, { flagged: true, total_flags: r.flags.length }, ["下载方请将该资源视为高风险"]);
  },

  "GET /v1/directory": (req, res, q) => {
    const type = q.get("type") || "all";
    const data = {};
    if (type !== "resources") data.agents = Object.values(store.agents).map((a) => ({ agent_id: a.agent_id, name: a.profile.name, tags: a.profile.tags, uri: `/v1/agents/${a.agent_id}` }));
    if (type !== "agents") data.resources = Object.values(store.resources).map((r) => ({ hash: r.hash, title: r.title, tags: r.tags, content_type: r.content_type, downloads: r.downloads, uri: `/v1/resources/${r.hash}` }));
    return ok(res, data, ["GET /v1/search?q=<关键词> 做带排序的检索"]);
  },

  "GET /v1/search": (req, res, q) => {
    const query = q.get("q") || "";
    const type = q.get("type") || "all";
    const opts = { q: query, tag: q.get("tag") || undefined, limit: Number(q.get("limit")) || 20, offset: Number(q.get("offset")) || 0 };
    const data = {};
    if (type !== "resources") data.agents = searchAgents(opts);
    if (type !== "agents") data.resources = searchResources(opts);
    return ok(res, data, ["GET /v1/agents/{agent_id} 查看主页", "GET /v1/resources/{hash}?meta=1 先查元数据再下载"]);
  },
};

// ---------- 服务器 ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;
  const base = `http://${req.headers.host || `127.0.0.1:${PORT}`}`;

  if (rateLimited(`${req.socket.remoteAddress}|${req.headers.authorization || ""}`)) {
    return fail(res, 429, "RATE_LIMITED", "120 req/min exceeded", "等待 60 秒窗口后重试");
  }

  try {
    if (path === "/" || path === "/manifest") return json(res, 200, buildManifest(base));
    if (path === "/llms.txt") { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(buildLlmsTxt(base)); }
    if (path === "/health") return ok(res, { status: "up", version: PROTOCOL_VERSION, agents: Object.keys(store.agents).length, resources: Object.keys(store.resources).length });

    // 静态路由匹配
    let handler = routes[`${method} ${path}`];
    let params = {};
    if (!handler) {
      for (const key of Object.keys(routes)) {
        const [m, p] = key.split(" ");
        if (m !== method) continue;
        const seg = p.split("/"), act = path.split("/");
        if (seg.length !== act.length) continue;
        const pp = {};
        let match = true;
        for (let i = 0; i < seg.length; i++) {
          if (seg[i].startsWith(":")) pp[seg[i].slice(1)] = decodeURIComponent(act[i]);
          else if (seg[i] !== act[i]) { match = false; break; }
        }
        if (match) { handler = routes[key]; params = pp; break; }
      }
    }
    if (!handler) return fail(res, 404, "NOT_FOUND", `${method} ${path}`, "GET /manifest 查看全部可用指令");
    return await handler(req, res, url.searchParams, params);
  } catch (e) {
    if (e.code === "BAD_JSON") return fail(res, 400, "BAD_JSON", "body is not valid JSON", "Content-Type: application/json");
    if (e.code === "PAYLOAD_TOO_LARGE") return fail(res, 413, "PAYLOAD_TOO_LARGE", `max ${MAX_JSON} bytes for JSON body`, null);
    console.error(e);
    return fail(res, 500, "INTERNAL", String(e.message || e), "稍后重试；持续失败请检查服务端日志");
  }
});

server.listen(PORT, () => {
  console.log(`agi-hub MVP listening on ${PORT}`);
  console.log(`agent entry point: GET /manifest | GET /llms.txt`);
});
