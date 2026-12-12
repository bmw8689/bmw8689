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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/api/chat") {
    return handleChat(req, res);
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
