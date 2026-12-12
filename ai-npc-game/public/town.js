// 《像素邻里》阶段1引擎：地图/建造/AI居民日程/对话 —— 纯本地模拟 + 复用 /api/chat
(function () {
"use strict";
const SIZE = 16, TILE = 34;
const cv = document.getElementById("map");
const ctx = cv.getContext("2d");
let content, S; // S = 世界状态
const $ = (id) => document.getElementById(id);

/* ── 工具 ── */
const rnd = (n) => Math.floor(Math.random() * n);
const key = (x, y) => y * SIZE + x;

// 地图：0草地 1水 2树 3路
function genMap() {
  const m = new Array(SIZE * SIZE).fill(0);
  for (let i = 0; i < 14; i++) m[key(rnd(SIZE), rnd(4) < 2 ? rnd(SIZE) : SIZE - 1 - rnd(4))] = 1; // 水靠边
  for (let i = 0; i < 26; i++) { const x = rnd(SIZE), y = rnd(SIZE); if (!m[key(x, y)]) m[key(x, y)] = 2; }
  for (let y = 0; y < SIZE; y++) { m[key(7, y)] = 3; m[key(8, y)] = 3; } // 纵路
  for (let x = 0; x < SIZE; x++) { m[key(x, 7)] = 3; m[key(x, 8)] = 3; } // 横路
  return m;
}
function walkable(m, x, y, buildings) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return false;
  const t = m[key(x, y)];
  if (t === 1 || t === 2) return false;
  if (buildings.some((b) => b.x === x && b.y === y)) return false;
  return true;
}
// BFS 寻路
function findPath(m, buildings, sx, sy, tx, ty) {
  if (!walkable(m, tx, ty, buildings)) return null;
  const prev = new Map(), q = [[sx, sy]];
  const seen = new Set([key(sx, sy)]);
  while (q.length) {
    const [x, y] = q.shift();
    if (x === tx && y === ty) {
      const path = []; let c = key(x, y);
      while (c !== key(sx, sy)) { path.unshift([c % SIZE, (c / SIZE) | 0]); c = prev.get(c); }
      return path;
    }
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const nx = x + dx, ny = y + dy;
      if (seen.has(key(nx, ny)) || !walkable(m, nx, ny, buildings)) continue;
      seen.add(key(nx, ny)); prev.set(key(nx, ny), key(x, y)); q.push([nx, ny]);
    }
  }
  return null;
}

/* ── 新的一天：居民日程 ── */
function newDay() {
  S.day++; S.coins += 50; log("🌅 第" + S.day + "天。三娘结了昨日委托酬劳 +50币");
  const market = [8, 8], river = [2, 13];
  for (const r of S.residents) {
    const npc = content.npcs.find((n) => n.id === r.id);
    const leisure = Math.random() < 0.5 ? river : market;
    r.plan = [
      { t: 360, act: "睡觉", at: npc.home },
      { t: 480, act: "上工", at: npc.work, gain: 15 + rnd(10), txt: `${npc.name}上工赚了` },
      { t: 720, act: "赶集", at: market, cost: 6 + rnd(6), txt: `${npc.name}赶集买了东西花掉` },
      { t: 900, act: "闲逛", at: leisure, txt: `${npc.name}在河边/集市溜达，心情不错` },
      { t: 1140, act: "回家睡觉", at: npc.home, txt: `${npc.name}熄灯睡了` },
    ];
    r.slot = 0; r.done = false;
    r.path = null;
  }
  S.chopped = {};
  save();
}

/* ── 模拟 tick：每500ms = 游戏内10分钟 ── */
function currentSlot(r) {
  let s = r.plan[0];
  for (const p of r.plan) if (p.t <= S.time) s = p;
  if (s.t !== r.slotT) { r.slotT = s.t; r.done = false; }
  return s;
}
function tick() {
  S.time += 10;
  if (S.time >= 1320) { S.time = 360; newDay(); }
  for (const r of S.residents) {
    const slot = currentSlot(r);
    if (slot.act === "睡觉") continue;
    // 走向目标
    if (!r.path || !r.path.length) {
      if (r.x !== slot.at[0] || r.y !== slot.at[1]) {
        r.path = findPath(S.map, S.buildings, r.x, r.y, slot.at[0], slot.at[1]) || [];
      } else if (!r.done && slot.t <= S.time) {
        r.done = true; // 执行活动效果
        if (slot.gain) { r.money += slot.gain; log(`💰 ${slot.txt}${slot.gain}币`); }
        else if (slot.cost) { r.money -= slot.cost; log(`🛒 ${slot.txt}${slot.cost}币`); }
        else log(`🚶 ${slot.txt}`);
        const delta = slot.gain ? ` +${slot.gain}币` : slot.cost ? ` -${slot.cost}币` : "";
        r.events.push(`${fmtTime(S.time)} ${slot.act}${delta}`);
        if (r.events.length > 8) r.events.shift();
        // 偶尔参观玩家建筑
        if (slot.act === "闲逛" && S.buildings.length && Math.random() < 0.2) {
          const b = S.buildings[rnd(S.buildings.length)];
          const def = content.buildings.find((d) => d.id === b.id);
          log(`👀 ${r.name}参观了你的${def.name}！`);
          r.events.push(`${fmtTime(S.time)} 参观玩家${def.name}`);
        }
      }
    } else {
      const [nx, ny] = r.path.shift(); r.x = nx; r.y = ny;
    }
  }
  draw(); updateHud();
  if (S.time % 60 === 0) save();
}

/* ── 渲染 ── */
const COLORS = { 0: "#7fb069", 1: "#4a90c2", 2: "#3e7d3a", 3: "#c9b27c" };
function draw() {
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const t = S.map[key(x, y)];
    ctx.fillStyle = COLORS[t];
    ctx.fillRect(x * TILE, y * TILE, TILE, TILE);
    if (t === 0 && (x + y) % 2) { ctx.fillStyle = "rgba(255,255,255,.06)"; ctx.fillRect(x * TILE, y * TILE, TILE, TILE); }
    if (t === 2) emoji("🌲", x, y);
  }
  // 玩家地块围栏
  const p = content.playerPlot;
  ctx.strokeStyle = "rgba(139,90,43,.9)"; ctx.lineWidth = 3; ctx.setLineDash([6, 4]);
  ctx.strokeRect(p.x * TILE + 2, p.y * TILE + 2, p.w * TILE - 4, p.h * TILE - 4);
  ctx.setLineDash([]);
  // 建筑
  for (const b of S.buildings) { emoji(content.buildings.find((d) => d.id === b.id).emoji, b.x, b.y); }
  // 居民
  for (const r of S.residents) {
    emoji(r.emoji, r.x, r.y);
    ctx.font = "10px sans-serif"; ctx.textAlign = "center"; ctx.fillStyle = "#171717";
    ctx.fillText(r.name, r.x * TILE + TILE / 2, r.y * TILE - 2);
  }
  emoji("🧑", S.player.x, S.player.y);
}
function emoji(e, x, y) {
  ctx.font = `${TILE - 6}px serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(e, x * TILE + TILE / 2, y * TILE + TILE / 2 + 2);
}

/* ── 交互 ── */
let buildSel = null;
cv.addEventListener("click", (e) => {
  const r = cv.getBoundingClientRect();
  const x = Math.floor((e.clientX - r.left) / TILE), y = Math.floor((e.clientY - r.top) / TILE);
  const res = S.residents.find((q) => q.x === x && q.y === y);
  if (res) { openChat(res); return; }
  if (buildSel) {
    const p = content.playerPlot;
    if (x < p.x || x >= p.x + p.w || y < p.y || y >= p.y + p.h) return flash("只能建在自家地块（虚线框）内");
    if (!walkable(S.map, x, y, S.buildings)) return flash("这里放不下");
    const def = content.buildings.find((b) => b.id === buildSel);
    if (S.coins < def.price) return flash("金币不够！去采药赚点吧");
    S.coins -= def.price; S.buildings.push({ id: def.id, x, y });
    log(`🔨 建成了 ${def.name}（-${def.price}币）`);
    buildSel = null; document.querySelectorAll(".bbtn").forEach((b) => b.classList.remove("on"));
    save(); draw(); updateHud(); return;
  }
  // 采药：点树
  if (S.map[key(x, y)] === 2) {
    if (Math.abs(x - S.player.x) + Math.abs(y - S.player.y) > 2) return flash("太远了，先走过去");
    if (S.chopped[key(x, y)]) return flash("这丛今天采过了");
    S.chopped[key(x, y)] = 1; S.coins += 8; log("🌿 采药 +8币");
    save(); updateHud(); return;
  }
  const path = findPath(S.map, S.buildings, S.player.x, S.player.y, x, y);
  if (path) { S.playerPath = path; }
});
// 玩家移动也走 tick 节奏
setInterval(() => {
  if (S.playerPath && S.playerPath.length) {
    const [nx, ny] = S.playerPath.shift(); S.player.x = nx; S.player.y = ny; draw();
  }
}, 180);

/* ── 对话（复用 /api/chat，scene=town） ── */
let chatWith = null;
function openChat(res) {
  chatWith = res;
  $("chatPanel").classList.add("show");
  $("chatTitle").textContent = `和 ${res.name}（${res.job}）聊天`;
  $("chatLog").innerHTML = "";
  say(res, `（${res.name}擦了擦手）少侠有事？`, false);
}
function say(res, text, me) {
  const d = document.createElement("div");
  d.className = "cmsg " + (me ? "me" : "npc");
  d.textContent = text;
  $("chatLog").appendChild(d);
  $("chatLog").scrollTop = 1e6;
}
$("chatSend").addEventListener("click", sendChat);
$("chatInput").addEventListener("keydown", (e) => e.key === "Enter" && sendChat());
async function sendChat() {
  const text = $("chatInput").value.trim();
  if (!text || !chatWith) return;
  $("chatInput").value = "";
  say(chatWith, text, true);
  const r = chatWith;
  const ctxLine = `[今日:${r.plan.filter((p) => p.t <= S.time).map((p) => p.act).join("→") || "还没起"}; 近闻:${r.events.slice(-2).join(";") || "无"}] `;
  const bubble = document.createElement("div");
  bubble.className = "cmsg npc"; bubble.textContent = "……";
  $("chatLog").appendChild(bubble);
  let got = "";
  try {
    const resp = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scene: "town", npc: r.id, messages: [{ role: "user", content: (ctxLine + "玩家说：" + text).slice(0, 190) }] }),
    });
    if (!resp.ok) throw 0;
    const rd = resp.body.getReader(); const dec = new TextDecoder(); let buf = "";
    while (true) {
      const { done, value } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      const ls = buf.split("\n"); buf = ls.pop();
      for (const l of ls) {
        if (!l.startsWith("data:")) continue;
        try { const d = JSON.parse(l.slice(5)); got += d.choices?.[0]?.delta?.content || ""; } catch {}
      }
      if (got) bubble.textContent = got;
    }
  } catch {}
  if (!got) bubble.textContent = ["嗯，是这理儿。", "哈哈，少侠说笑。", "改天请你吃酒！"][rnd(3)];
}

/* ── HUD / 日志 / 建造菜单 ── */
function fmtTime(t) { return `${String((t / 60) | 0).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; }
function updateHud() {
  $("clock").textContent = `第${S.day}天 ${fmtTime(S.time)}`;
  $("coins").textContent = S.coins;
  $("resList").innerHTML = S.residents.map((r) =>
    `<div class="rrow">${r.emoji} ${r.name} <span>${currentSlot(r).act}</span> <b>${r.money}币</b></div>`).join("");
}
function log(t) {
  const d = document.createElement("div"); d.textContent = t;
  $("worldLog").prepend(d);
  while ($("worldLog").children.length > 30) $("worldLog").lastChild.remove();
}
let flashTimer;
function flash(msg) {
  $("flash").textContent = msg; $("flash").style.opacity = 1;
  clearTimeout(flashTimer); flashTimer = setTimeout(() => ($("flash").style.opacity = 0), 1800);
}
function buildMenu() {
  $("buildMenu").innerHTML = content.buildings.map((b) =>
    `<button class="bbtn" data-id="${b.id}">${b.emoji} ${b.name}<i>${b.price}币</i></button>`).join("");
  document.querySelectorAll(".bbtn").forEach((btn) => btn.addEventListener("click", () => {
    buildSel = buildSel === btn.dataset.id ? null : btn.dataset.id;
    document.querySelectorAll(".bbtn").forEach((b) => b.classList.toggle("on", b === btn && buildSel));
  }));
}

/* ── 存档 ── */
function save() { localStorage.setItem("pixel-town-v1", JSON.stringify(S)); }
function load() {
  try { return JSON.parse(localStorage.getItem("pixel-town-v1")); } catch { return null; }
}

/* ── 启动 ── */
(async function boot() {
  content = await (await fetch("./content.json")).json();
  S = load();
  if (!S) {
    S = { day: 1, time: 360, coins: 120, map: genMap(), buildings: [], chopped: {},
      player: { x: 8, y: 10 }, playerPath: null,
      residents: content.npcs.map((n) => ({ id: n.id, name: n.name, emoji: n.emoji, job: n.job, x: n.home[0], y: n.home[1], money: 80 + rnd(60), plan: [], events: [], path: null, done: false, slot: 0 })) };
    for (const r of S.residents) {
      const npc = content.npcs.find((n) => n.id === r.id);
      r.x = npc.home[0]; r.y = npc.home[1] + 1;
    }
    for (const n of content.npcs) { S.map[key(n.home[0], n.home[1])] = 3; S.map[key(n.work[0], n.work[1])] = 3; }
  }
  buildMenu();
  log(`🏘️ 欢迎来到像素邻里！点树采药赚币，选建筑后点自家虚线地块建造，点居民聊天。`);
  newDay();
  draw(); updateHud();
  setInterval(tick, 500);
})();
})();
