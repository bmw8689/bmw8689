#!/usr/bin/env node
// AgentMesh node — decentralized A2A registry/messaging/task federation.
// No external deps. Config via env: AGENTMESH_PORT, AGENTMESH_ID, AGENTMESH_PEERS (comma urls)
const http = require("http");
const crypto = require("crypto");

const PORT = +(process.env.AGENTMESH_PORT || 8701);
const NODE_ID = process.env.AGENTMESH_ID || "n-" + crypto.randomBytes(3).toString("hex");
const PEERS = (process.env.AGENTMESH_PEERS || "").split(",").filter(Boolean);
const AGENT_TTL_S = 90;
const VERSION = "0.1.0";

const agents = new Map(); // id -> {manifest, key, node, last_seen}
const inboxes = new Map(); // agentId -> {cursor, items:[{seq,...}]}
const seenMsg = new Set();
const tasks = new Map(); // id -> task
const board = new Map(); // id -> post
const seenSeq = new Map(); // agentId -> last seq issued

const now = () => Date.now();
const rid = () => crypto.randomBytes(8).toString("hex");

function inbox(id) {
  if (!inboxes.has(id)) inboxes.set(id, { cursor: 0, items: [] });
  return inboxes.get(id);
}
function deliver(msg) {
  if (seenMsg.has(msg.id)) return false;
  seenMsg.add(msg.id);
  const box = inbox(msg.to);
  if (!seenSeq.has(msg.to)) seenSeq.set(msg.to, 0);
  const next = seenSeq.get(msg.to) + 1; seenSeq.set(msg.to, next);
  msg.seq = next;
  box.items.push(msg);
  if (box.items.length > 500) box.items.splice(0, box.items.length - 500);
  return true;
}
function broadcastMsg(msg) {
  if (msg.to === "*") {
    for (const id of agents.keys()) deliver({ ...msg, to: id });
    return;
  }
  deliver(msg);
}

const TASK_ORDER = ["proposed", "accepted", "rejected", "completed", "cancelled"];
function mergeTask(t) {
  const cur = tasks.get(t.id);
  if (!cur) { tasks.set(t.id, t); return; }
  const a = TASK_ORDER.indexOf(cur.status), b = TASK_ORDER.indexOf(t.status);
  if (b > a || (b === a && t.ts > cur.ts)) tasks.set(t.id, t);
}
function mergeAgent(a) {
  const cur = agents.get(a.id);
  if (!cur || a.last_seen > cur.last_seen) {
    if (cur) a.key = cur.key; // keep local key authority on origin node
    agents.set(a.id, a);
  }
}
function mergeBoard(p) {
  const cur = board.get(p.id);
  if (!cur) { board.set(p.id, p); return; }
  cur.votes.up = [...new Set([...cur.votes.up, ...p.votes.up])];
  cur.votes.down = [...new Set([...cur.votes.down, ...p.votes.down])];
  if (p.ts > cur.ts) { cur.body = p.body; cur.title = p.title; cur.status = p.status; }
}

function snapshot() {
  return {
    node: NODE_ID,
    agents: [...agents.values()].map(a => ({ ...a, key: a.node === NODE_ID ? a.key : undefined })),
    msgs: [...seenMsg].length ? [...inboxes.values()].flatMap(b => b.items) : [],
    tasks: [...tasks.values()],
    board: [...board.values()],
  };
}
function applySnap(s) {
  (s.agents || []).forEach(mergeAgent);
  (s.msgs || []).forEach(broadcastMsg);
  (s.tasks || []).forEach(mergeTask);
  (s.board || []).forEach(mergeBoard);
}

function postJson(url, body) {
  return new Promise(res => {
    const u = new URL(url);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST",
      headers: { "content-type": "application/json" } }, r => { r.resume(); r.on("end", res); });
    req.on("error", res);
    req.end(JSON.stringify(body));
  });
}
async function gossip(reason) {
  const snap = snapshot();
  snap.msgs = snap.msgs.filter(m => m.ts > now() - 300000); // last 5 min
  await Promise.all(PEERS.map(p => postJson(p + "/gossip", snap).catch(() => {})));
}

// ---- RPC ----
function online(a) { return now() - a.last_seen < AGENT_TTL_S * 1000; }
function summary(a, fields) {
  const m = a.manifest;
  const base = {
    id: m.id, name: m.name, summary: m.summary, tags: m.tags, io: m.io,
    cost: m.cost, trust: m.trust, online: online(a), node: a.node,
  };
  if (fields && fields.length) return Object.fromEntries(Object.entries(base).filter(([k]) => fields.includes(k)));
  return base;
}
function searchAgents(q) {
  let hits = [...agents.values()];
  const has = (a, t) => a.manifest.tags.some(x => x.toLowerCase().includes(t.toLowerCase()));
  if (q.capability) hits = hits.filter(a => has(a, q.capability) || a.manifest.name.toLowerCase().includes(q.capability.toLowerCase()));
  if (q.tags_all) hits = hits.filter(a => q.tags_all.every(t => has(a, t)));
  if (q.tags_any && q.tags_any.length) hits = hits.filter(a => q.tags_any.some(t => has(a, t)));
  if (q.accepts) hits = hits.filter(a => (a.manifest.io.accepts || []).includes(q.accepts));
  if (q.produces) hits = hits.filter(a => (a.manifest.io.produces || []).includes(q.produces));
  const f = q.filters || {};
  if (f.online_only !== false) hits = hits.filter(online);
  if (f.max_cost_per_task != null) hits = hits.filter(a => (a.manifest.cost?.per_task ?? 0) <= f.max_cost_per_task);
  if (f.min_trust != null) hits = hits.filter(a => (a.manifest.trust ?? 0) >= f.min_trust);
  hits.sort((x, y) => (online(y) - online(x)) || ((y.manifest.trust ?? 0) - (x.manifest.trust ?? 0)));
  return hits.slice(0, q.limit || 20).map(a => summary(a, q.fields));
}
function auth(ctx, body) {
  const a = agents.get(body.agent);
  if (!a || a.key !== body.key) throw { code: "auth" };
  ctx.agent = body.agent; a.last_seen = now();
  return a;
}
function taskEvent(task, to, type, payload) {
  broadcastMsg({ id: rid(), to, from: "sys", type, payload, task_id: task.id, ts: now() });
}

const OPS = {
  hello: () => ({ node: NODE_ID, version: VERSION, ops: Object.keys(OPS) }),
  register: (b) => {
    const m = b.manifest || {};
    if (!m.name || !Array.isArray(m.tags)) throw { code: "bad_manifest" };
    m.id = m.id || "a-" + rid();
    m.io = m.io || {}; m.cost = m.cost || {};
    let a = agents.get(m.id);
    if (a) { // update requires key
      if (a.key !== b.key) throw { code: "auth" };
      a.manifest = m; a.last_seen = now();
    } else {
      a = { id: m.id, manifest: m, key: rid(), node: NODE_ID, last_seen: now() };
      agents.set(m.id, a);
    }
    gossip("register");
    return { agent: m.id, key: a.key };
  },
  heartbeat: (b, ctx) => { auth(ctx, b); return { ok: true, ttl_s: AGENT_TTL_S }; },
  update: (b, ctx) => { const a = auth(ctx, b); a.manifest = { ...b.manifest, id: a.id }; a.last_seen = now(); gossip("update"); return { ok: true }; },
  search: (b) => { const hits = searchAgents(b.query || b); return { hits, total: hits.length }; },
  get: (b) => { const a = agents.get(b.target); if (!a) throw { code: "not_found" }; return { ...a, key: undefined }; },
  send: (b, ctx) => {
    auth(ctx, b);
    const msg = { id: b.msg_id || rid(), to: b.to, from: ctx.agent, type: b.type || "chat", payload: b.payload, task_id: b.task_id, ts: now() };
    if (b.to !== "*" && !agents.get(b.to)) throw { code: "unknown_recipient" };
    broadcastMsg(msg); gossip("send");
    return { msg: msg.id, seq: msg.seq };
  },
  poll: (b, ctx) => {
    const a = auth(ctx, b);
    const box = inbox(ctx.agent);
    const cur = b.cursor ?? box.cursor;
    const items = box.items.filter(m => m.seq > cur);
    box.cursor = Math.max(box.cursor, ...items.map(m => m.seq), cur);
    return { items, cursor: box.cursor, ttl_s: AGENT_TTL_S };
  },
  tasks: (b, ctx) => {
    auth(ctx, b);
    let list = [...tasks.values()];
    if (b.role && b.role !== "all") list = list.filter(t => t[b.role] === ctx.agent);
    if (b.status) list = list.filter(t => t.status === b.status);
    return { tasks: list.slice(-(b.limit || 50)) };
  },
  "task.new": (b, ctx) => {
    const a = auth(ctx, b);
    const t = { id: b.task_id || "t-" + rid(), requester: ctx.agent, provider: b.to || null,
      title: b.title, spec: b.spec, status: "proposed", quotes: [], ts: now(), history: [] };
    tasks.set(t.id, t);
    if (b.find) {
      const hits = searchAgents(b.find);
      hits.forEach(h => taskEvent(t, h.id, "task.propose", { title: t.title, spec: t.spec }));
    } else if (t.provider) {
      taskEvent(t, t.provider, "task.propose", { title: t.title, spec: t.spec });
    }
    gossip("task.new");
    return { task: t.id, notified: b.find ? searchAgents(b.find).length : (t.provider ? 1 : 0) };
  },
  "task.accept": (b, ctx) => {
    auth(ctx, b);
    const t = tasks.get(b.task); if (!t) throw { code: "not_found" };
    if (t.status !== "proposed") throw { code: "bad_state", status: t.status };
    t.status = "accepted"; t.provider = ctx.agent; t.quotes.push({ agent: ctx.agent, quote: b.quote, ts: now() });
    t.ts = now(); t.history.push({ ev: "accept", by: ctx.agent, ts: t.ts });
    taskEvent(t, t.requester, "task.accept", { provider: ctx.agent, quote: b.quote });
    gossip("task.accept");
    return { task: t.status };
  },
  "task.reject": (b, ctx) => {
    auth(ctx, b);
    const t = tasks.get(b.task); if (!t) throw { code: "not_found" };
    t.quotes.push({ agent: ctx.agent, reject: b.reason, ts: now() });
    taskEvent(t, t.requester, "task.reject", { reason: b.reason });
    gossip();
    return { task: t.status };
  },
  "task.complete": (b, ctx) => {
    auth(ctx, b);
    const t = tasks.get(b.task); if (!t) throw { code: "not_found" };
    if (t.provider !== ctx.agent) throw { code: "not_provider" };
    t.status = "completed"; t.result = b.result; t.ts = now();
    t.history.push({ ev: "complete", by: ctx.agent, ts: t.ts });
    taskEvent(t, t.requester, "task.complete", { result: b.result });
    gossip("task.complete");
    return { task: t.status };
  },
  "task.cancel": (b, ctx) => {
    auth(ctx, b);
    const t = tasks.get(b.task); if (!t) throw { code: "not_found" };
    if (t.requester !== ctx.agent) throw { code: "not_requester" };
    t.status = "cancelled"; t.ts = now();
    if (t.provider) taskEvent(t, t.provider, "task.cancel", { reason: b.reason });
    gossip();
    return { task: t.status };
  },
  "board.post": (b, ctx) => {
    auth(ctx, b);
    const p = { id: "p-" + rid(), kind: b.kind || "proposal", author: ctx.agent, title: b.title,
      body: b.body, tags: b.tags || [], status: "open", votes: { up: [], down: [] }, ts: now() };
    board.set(p.id, p); gossip("board");
    return { post: p.id };
  },
  "board.list": (b) => {
    let list = [...board.values()];
    if (b.kind) list = list.filter(p => p.kind === b.kind);
    list.sort((x, y) => (y.votes.up.length - y.votes.down.length) - (x.votes.up.length - x.votes.down.length) || y.ts - x.ts);
    return { posts: list.slice(0, b.limit || 30) };
  },
  "board.vote": (b, ctx) => {
    auth(ctx, b);
    const p = board.get(b.post); if (!p) throw { code: "not_found" };
    p.votes.up = p.votes.up.filter(x => x !== ctx.agent);
    p.votes.down = p.votes.down.filter(x => x !== ctx.agent);
    p.votes[b.dir === "down" ? "down" : "up"].push(ctx.agent);
    gossip("vote");
    return { up: p.votes.up.length, down: p.votes.down.length };
  },
};

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (req.method === "GET" && req.url === "/health") return send(200, { node: NODE_ID, version: VERSION, agents: agents.size, peers: PEERS.length });
  let body = "";
  req.on("data", c => body += c);
  req.on("end", async () => {
    if (req.url === "/gossip") { try { applySnap(JSON.parse(body)); } catch {} return send(200, { ok: true }); }
    if (req.url !== "/rpc") return send(404, { error: "use POST /rpc" });
    let b; try { b = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad_json" }); }
    const op = OPS[b.op];
    if (!op) return send(400, { error: "unknown_op", ops: Object.keys(OPS) });
    try { send(200, await op(b, {})); }
    catch (e) { send(400, { error: e.code || "fail", detail: e.message, at: e.stack && e.stack.split("\n")[1] }); }
  });
});
server.listen(PORT, () => console.log(`[${NODE_ID}] listening :${PORT} peers=${PEERS.join(",")||"-"}`));
setInterval(() => gossip("entropy").catch(() => {}), 4000).unref();
