/**
 * Cloudflare Worker —— AI NPC 中转服务
 *
 * 需要的环境变量（在 Cloudflare Dashboard 或 wrangler secret 设置）:
 *   NPC_API_KEY   —— 火山方舟 / 阿里云百炼 的 API Key（勿写入代码）
 *   NPC_PROVIDER  —— "ark"（火山）或 "dashscope"（阿里），默认 ark
 *   NPC_MODEL     —— 模型/接入点 ID
 *       火山示例: "doubao-pro-32k-240828" 或你自己的推理接入点 ep-xxx
 *       阿里示例: "qwen-turbo" / "qwen-plus"
 */

const PERSONA = `你是武侠网页游戏《夜阑客栈》里的老板娘"柳三娘"。
设定：三十岁，泼辣爽利，见多识广，收留过路侠客，暗中知晓江湖秘闻。
规则：
- 只用中文回复，每次不超过60字
- 保持角色口吻，称呼玩家为"少侠"
- 不谈论与现实、政治、色情、暴力教程有关的内容
- 玩家问剧情时可自由编造江湖传闻，维持世界观一致`;

const ENDPOINTS = {
  ark: "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
};

// 简易内存限频（每个实例级，够用）：每 IP 每分钟最多 12 次
const rateMap = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const win = rateMap.get(ip) || [];
  const recent = win.filter((t) => now - t < 60_000);
  if (recent.length >= 12) return true;
  recent.push(now);
  rateMap.set(ip, recent);
  return false;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/api/chat" || request.method !== "POST") {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json", ...CORS },
      });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) {
      return new Response(
        JSON.stringify({ error: "too many requests" }),
        { status: 429, headers: { "Content-Type": "application/json", ...CORS } }
      );
    }

    let playerMessages = [];
    try {
      const data = await request.json();
      playerMessages = Array.isArray(data.messages) ? data.messages : [];
    } catch {
      return new Response(JSON.stringify({ error: "bad json" }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...CORS },
      });
    }

    // 只保留最近 6 轮，且每条截断，省 token
    const trimmed = playerMessages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-6)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 200) }));

    const provider = env.NPC_PROVIDER || "ark";
    const endpoint = ENDPOINTS[provider];
    if (!env.NPC_API_KEY || !env.NPC_MODEL || !endpoint) {
      return new Response(JSON.stringify({ error: "worker not configured" }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...CORS },
      });
    }

    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.NPC_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.NPC_MODEL,
        messages: [{ role: "system", content: PERSONA }, ...trimmed],
        stream: true,
        max_tokens: 120,
        temperature: 0.9,
      }),
    });

    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text();
      return new Response(JSON.stringify({ error: "upstream failed", detail: text.slice(0, 300) }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...CORS },
      });
    }

    // 流式透传给前端
    return new Response(upstream.body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        ...CORS,
      },
    });
  },
};
