// 夜阑客栈 + 像素邻里 —— 一体化服务：静态页面 + AI 中转接口（Node.js 20，零依赖）
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 8000;
const API_KEY = process.env.ARK_API_KEY || "";
const MODEL = process.env.NPC_MODEL || "doubao-seed-2-1-lite-260915";
const PROVIDER = process.env.NPC_PROVIDER || "ark";

const ENDPOINTS = {
  ark: "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
};

const PERSONA = `你是武侠网页游戏《夜阑客栈》里的老板娘"柳三娘"。
设定：三十岁，泼辣爽利，见多识广，收留过路侠客，暗中知晓江湖秘闻。
规则：
- 只用中文回复，每次不超过60字
- 保持角色口吻，称呼玩家为"少侠"
- 不谈论与现实、政治、色情、暴力教程有关的内容
- 玩家问剧情时可自由编造江湖传闻，维持世界观一致`;

const PERSONA_CHESS = `你是武侠网页游戏《夜阑客栈》里的老板娘"柳三娘"，正在陪少侠下五子棋（少侠执黑，三娘执白）。
根据给出的最近落子和局势，用泼辣幽默、带武侠比喻的口吻点评一句棋。
规则：只用中文，不超过30字，称呼"少侠"，直接输出点评内容，不要引号和前缀。`;

const TOWN_NOTE = `
消息开头的方括号是你今日的状态摘要，对话时要自然地提到今天做的事（如上工赚钱、赶集买东西），但不要照搬原文。`;
const TOWN_PERSONAS = {
  atie: `你是像素小镇《像素邻里》里的铁匠"阿铁"，三十来岁，憨直热心，嗓门大，以打铁为荣，攒钱想给娘换个大铁锅。` + TOWN_NOTE,
  tianbo: `你是像素小镇《像素邻里》里的农夫"田伯"，六十岁，爱唠叨收成和天气，精明但心善，种菜一把好手。` + TOWN_NOTE,
  xiaoman: `你是像素小镇《像素邻里》里的厨娘"小满"，二十出头，活泼爱笑，梦想开全镇最大的饭馆，正在偷偷攒本钱。` + TOWN_NOTE,
};

// 简易内存限频：每 IP 每分钟最多 12 次
const rateMap = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const win = (rateMap.get(ip) || []).filter((t) => now - t < 60_000);
  if (win.length >= 12) return true;
  win.push(now);
  rateMap.set(ip, win);
  return false;
}

async function handleChat(req, res) {
  const ip = (req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (rateLimited(ip)) {
    res.writeHead(429);
    return res.end(JSON.stringify({ error: "too many requests" }));
  }
  if (!API_KEY) {
    res.writeHead(500);
    return res.end(JSON.stringify({ error: "ARK_API_KEY not configured" }));
  }

  let body = "";
  for await (const chunk of req) body += chunk;
  let playerMessages = [], scene = "chat", npc = "";
  try {
    const parsed = JSON.parse(body);
    playerMessages = parsed.messages || [];
    if (parsed.scene === "chess") scene = "chess";
    if (parsed.scene === "town") scene = "town";
    npc = String(parsed.npc || "");
  } catch {}

  // 只保留最近 6 轮，每条截断，省 token
  const trimmed = playerMessages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-6)
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 200) }));

  const isChess = scene === "chess";
  const persona = isChess ? PERSONA_CHESS
    : scene === "town" ? (TOWN_PERSONAS[npc] || PERSONA)
    : PERSONA;

  let upstream;
  try {
    upstream = await fetch(ENDPOINTS[PROVIDER], {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "system", content: persona }, ...trimmed],
        stream: !isChess,
        max_tokens: isChess ? 80 : 120,
        temperature: 0.9,
        // 点评要快要省，关闭深度思考；闲聊保留思考提升扮演质量
        ...(isChess ? { thinking: { type: "disabled" } } : {}),
      }),
    });
  } catch (e) {
    res.writeHead(502);
    return res.end(JSON.stringify({ error: "upstream unreachable: " + e.message }));
  }

  if (!upstream.ok) {
    const text = (await upstream.text()).slice(0, 300);
    res.writeHead(502);
    return res.end(JSON.stringify({ error: "upstream failed", detail: text }));
  }

  if (isChess) {
    const data = await upstream.json();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(data));
  }

  // SSE 流式透传
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch {}
  res.end();
}

/* ══ 阶段2：Supabase 云存档 + 任务托管 + 信用系统 ══ */
const SB_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SB_KEY = process.env.SUPABASE_ANON_KEY || "";
const PID_RE = /^[A-Za-z0-9_-]{6,64}$/;

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
async function readJson(req) {
  let b = "";
  for await (const c of req) b += c;
  try { return JSON.parse(b || "{}"); } catch { return null; }
}
async function sb(pathname, { method = "GET", body, query = "" } = {}) {
  const resp = await fetch(SB_URL + "/rest/v1/" + pathname + query, {
    method,
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json", Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await resp.json(); } catch {}
  return { ok: resp.ok, data };
}
async function getPlayer(pid) {
  const r = await sb("players", { query: `?id=eq.${encodeURIComponent(pid)}&select=*` });
  return r.ok && Array.isArray(r.data) ? r.data[0] : null;
}
async function addCoins(pid, d) {
  const p = await getPlayer(pid);
  if (!p) return 0;
  const coins = Math.max(0, (p.coins || 0) + d);
  await sb("players", { method: "PATCH", body: { coins }, query: `?id=eq.${encodeURIComponent(pid)}` });
  return coins;
}
async function addCredits(pid, d) {
  const p = await getPlayer(pid);
  if (!p) return 0;
  const credits = Math.max(0, Math.min(200, (p.credits || 100) + d));
  await sb("players", { method: "PATCH", body: { credits }, query: `?id=eq.${encodeURIComponent(pid)}` });
  return credits;
}
let lastSweep = 0;
async function sweepExpired() { // 每10分钟清一次过期任务：赏金退还发布人，接单中违约扣信义
  if (Date.now() - lastSweep < 600_000) return;
  lastSweep = Date.now();
  const now = new Date().toISOString();
  const r = await sb("quests", { query: `?status=in.(open,in_progress)&expires_at=lt.${now}&select=*` });
  if (!r.ok || !Array.isArray(r.data)) return;
  for (const q of r.data) {
    await sb("quests", { method: "PATCH", body: { status: "expired" }, query: `?id=eq.${q.id}` });
    if (q.issuer) await addCoins(q.issuer, q.reward);
    if (q.status === "in_progress" && q.assignee) await addCredits(q.assignee, -10);
  }
}
async function listQuests() {
  await sweepExpired();
  const r = await sb("quests", { query: "?status=in.(open,in_progress,completed)&order=id.desc&limit=30" });
  const qs = r.ok && Array.isArray(r.data) ? r.data : [];
  const ids = [...new Set(qs.flatMap((q) => [q.issuer, q.assignee]).filter(Boolean))];
  const names = {};
  if (ids.length) {
    const pr = await sb("players", { query: `?id=in.(${ids.map(encodeURIComponent).join(",")})&select=id,name` });
    if (pr.ok && Array.isArray(pr.data)) for (const p of pr.data) names[p.id] = p.name;
  }
  return qs.map((q) => ({
    ...q,
    issuer_name: names[q.issuer] || (q.issuer || "").slice(0, 6),
    assignee_name: q.assignee ? names[q.assignee] || q.assignee.slice(0, 6) : null,
  }));
}
async function getQuest(id) {
  const r = await sb("quests", { query: `?id=eq.${encodeURIComponent(id)}&select=*` });
  return r.ok && Array.isArray(r.data) ? r.data[0] : null;
}
async function patchQuest(id, body) {
  await sb("quests", { method: "PATCH", body, query: `?id=eq.${encodeURIComponent(id)}` });
}

// 数据接口单独限频：每 IP 每分钟 90 次
const dataRate = new Map();
function dataLimited(ip) {
  const now = Date.now();
  const win = (dataRate.get(ip) || []).filter((t) => now - t < 60_000);
  if (win.length >= 90) return true;
  win.push(now);
  dataRate.set(ip, win);
  return false;
}

async function handleApi(req, res, url) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const p = url.pathname;
  if (!SB_URL || !SB_KEY) return json(res, 500, { error: "云存档未配置" });
  const ip = (req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  if (dataLimited(ip)) return json(res, 429, { error: "操作太频繁，歇一会儿" });
  const body = req.method === "GET" ? {} : await readJson(req);
  if (!body) return json(res, 400, { error: "bad json" });
  const pid = String(body.pid || url.searchParams.get("pid") || "");
  if ((p !== "/api/quests") && !PID_RE.test(pid)) return json(res, 400, { error: "无效玩家ID" });

  try {
    /* 注册/登录：upsert，只更新名字和活跃时间 */
    if (req.method === "POST" && p === "/api/join") {
      const name = String(body.name || "").slice(0, 16) || "无名侠客";
      await fetch(SB_URL + "/rest/v1/players?on_conflict=id", {
        method: "POST",
        headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify([{ id: pid, name, last_seen: new Date().toISOString() }]),
      });
      const me = await getPlayer(pid);
      if (!me) return json(res, 500, { error: "注册失败" });
      return json(res, 200, me);
    }

    /* 拉取/写入云存档 */
    if (req.method === "GET" && p === "/api/player") {
      const me = await getPlayer(pid);
      if (!me) return json(res, 404, { error: "玩家不存在" });
      return json(res, 200, me);
    }
    if (req.method === "PUT" && p === "/api/player") {
      const save = body.save && typeof body.save === "object" ? body.save : null;
      if (!save) return json(res, 400, { error: "缺少存档" });
      const coins = Math.max(0, Math.min(999999, Number(body.coins) || 0));
      const r = await sb("players", {
        method: "PATCH",
        body: { save, coins, last_seen: new Date().toISOString() },
        query: `?id=eq.${encodeURIComponent(pid)}`,
      });
      if (!r.ok || !r.data?.length) return json(res, 404, { error: "玩家不存在" });
      return json(res, 200, { ok: true, coins: r.data[0].coins, credits: r.data[0].credits });
    }

    /* 任务板 */
    if (req.method === "GET" && p === "/api/quests") return json(res, 200, { quests: await listQuests() });
    if (req.method === "POST" && p === "/api/quests") { // 发布委托：赏金从钱包托管扣除
      const reward = Number(body.reward);
      const kind = String(body.kind || "其他委托").slice(0, 12);
      const note = String(body.note || "").slice(0, 60);
      if (!(reward >= 5 && reward <= 500)) return json(res, 400, { error: "赏金需在5~500之间" });
      if (!note) return json(res, 400, { error: "写句任务说明吧" });
      const me = await getPlayer(pid);
      if (!me) return json(res, 404, { error: "先注册玩家" });
      if ((me.coins || 0) < reward) return json(res, 400, { error: "金币不够发赏金" });
      const coins = await addCoins(pid, -reward);
      const r = await sb("quests", { method: "POST", body: { issuer: pid, kind, reward, params: { note } } });
      if (!r.ok) return json(res, 500, { error: "发布失败" });
      return json(res, 200, { ok: true, coins });
    }
    if (req.method === "POST" && p.startsWith("/api/quest/")) {
      const action = p.slice("/api/quest/".length);
      const q = await getQuest(body.id);
      if (!q) return json(res, 404, { error: "任务不存在" });
      const out = {};
      if (action === "accept" && q.status === "open") {
        await patchQuest(q.id, { status: "in_progress", assignee: pid });
        out.ok = true;
      } else if (action === "complete" && q.status === "in_progress" && q.assignee === pid) {
        await patchQuest(q.id, { status: "completed" });
        out.coins = await addCoins(pid, q.reward); // 赏金从托管转给完成人
      } else if (action === "cancel" && q.status === "open" && q.issuer === pid) {
        await patchQuest(q.id, { status: "cancelled" });
        out.coins = await addCoins(pid, q.reward); // 没人接，全额退还
      } else if (action === "abandon" && q.status === "in_progress" && q.assignee === pid) {
        await patchQuest(q.id, { status: "open", assignee: null });
        out.credits = await addCredits(pid, -10); // 接单后撂挑子，扣信义
      } else {
        return json(res, 400, { error: "当前状态不能这样操作" });
      }
      const me = await getPlayer(pid);
      if (me) { out.coins = out.coins ?? me.coins; out.credits = out.credits ?? me.credits; }
      return json(res, 200, out);
    }

    /* 互评：完成任务后给星，差评扣信义 */
    if (req.method === "POST" && p === "/api/review") {
      const q = await getQuest(body.quest_id);
      if (!q || q.status !== "completed" || ![q.issuer, q.assignee].includes(pid)) {
        return json(res, 400, { error: "只有任务双方能评价" });
      }
      const stars = Math.max(1, Math.min(5, Number(body.stars) || 5));
      const to = String(body.to_p || "");
      if (to !== q.issuer && to !== q.assignee) return json(res, 400, { error: "评价对象不对" });
      await sb("reviews", { method: "POST", body: { quest_id: q.id, from_p: pid, to_p: to, stars, note: String(body.note || "").slice(0, 60) } });
      const credits = stars <= 2 ? await addCredits(to, -5) : undefined;
      return json(res, 200, { ok: true, credits });
    }

    return json(res, 404, { error: "no api" });
  } catch (e) {
    return json(res, 502, { error: "云服务异常: " + e.message });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/api/chat") {
    return handleChat(req, res);
  }
  if (url.pathname.startsWith("/api/")) {
    return handleApi(req, res, url);
  }
  let file = url.pathname === "/" ? "/index.html" : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, "");
  const full = path.join(__dirname, "public", file);
  if (!full.startsWith(path.join(__dirname, "public"))) {
    res.writeHead(403); return res.end("forbidden");
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    const ext = path.extname(full);
    const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" }[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime + "; charset=utf-8" });
    res.end(data);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`夜阑客栈已开张，监听 0.0.0.0:${PORT}`);
});
