// 《像素邻里》阶段1.5引擎：无限分块大陆 + 相机 + 自由圈地 + AI居民日程 —— 本地模拟 + 复用 /api/chat
(function () {
"use strict";
const TILE = 34, VIEW = 16; // 视口 16×16 格
const cv = document.getElementById("map");
const ctx = cv.getContext("2d");
let content, S;
const $ = (id) => document.getElementById(id);
const rnd = (n) => Math.floor(Math.random() * n);

/* ── 无限地图：按坐标哈希出地形（0草 1水 2树 3路）── */
function hash(x, y) {
  let h = (x * 374761393 + y * 668265263) ^ 0x5bf03635;
  h = (h ^ (h >> 13)) * 1274126177;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}
function tileAt(x, y) {
  if (Math.abs(x - 8) <= 8 && Math.abs(y - 8) <= 8) {
    // 新手村：固定布局（与阶段1一致）
    const vx = x, vy = y;
    if (vx === 7 || vx === 8 || vy === 7 || vy === 8) return 3;
    const h = hash(vx * 7 + 100, vy * 13 + 100);
    if (h < 0.06) return 1;
    if (h < 0.2) return 2;
    return 0;
  }
  const h = hash(x, y);
  if (h < 0.1) return 1;   // 湖
  if (h < 0.32) return 2;  // 林
  return 0;
}
const occupied = (x, y) => S.buildings.some((b) => b.x === x && b.y === y);
function walkable(x, y) {
  const t = tileAt(x, y);
  return t !== 1 && t !== 2 && !occupied(x, y);
}

/* ── BFS 寻路（限制在玩家周围 40 格窗口内）── */
function findPath(sx, sy, tx, ty) {
  if (!walkable(tx, ty)) return null;
  const key = (x, y) => (y + 2000) * 4096 + (x + 2000);
  const prev = new Map(), q = [[sx, sy]];
  const seen = new Set([key(sx, sy)]);
  while (q.length) {
    const [x, y] = q.shift();
    if (x === tx && y === ty) {
      const path = []; let c = [x, y];
      while (!(c[0] === sx && c[1] === sy)) {
        path.unshift(c);
        c = prev.get(key(c[0], c[1]));
      }
      return path;
    }
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const nx = x + dx, ny = y + dy;
      if (Math.abs(nx - sx) > 40 || Math.abs(ny - sy) > 40) continue;
      if (seen.has(key(nx, ny)) || !walkable(nx, ny)) continue;
      seen.add(key(nx, ny)); prev.set(key(nx, ny), [x, y]); q.push([nx, ny]);
    }
  }
  return null;
}

/* ── 地块（自由圈地）── */
const PLOT_W = 6, PLOT_H = 5;
function canClaim(x0, y0) {
  for (let y = y0; y < y0 + PLOT_H; y++) for (let x = x0; x < x0 + PLOT_W; x++) {
    const t = tileAt(x, y);
    if (t === 1 || t === 2 || occupied(x, y)) return false;
    for (const p of S.plots)
      if (x >= p.x - 1 && x < p.x + PLOT_W + 1 && y >= p.y - 1 && y < p.y + PLOT_H + 1) return false;
  }
  return true;
}
function claimPlot() {
  const x0 = S.player.x - 2, y0 = S.player.y - 2;
  for (let r = 0; r <= 3; r++) { // 就近微调尝试
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (canClaim(x0 + dx, y0 + dy)) {
        S.plots.push({ x: x0 + dx, y: y0 + dy, w: PLOT_W, h: PLOT_H });
        log(`📜 圈地成功！(${x0 + dx},${y0 + dy}) 起 ${PLOT_W}×${PLOT_H}`);
        save(); return;
      }
    }
  }
  flash("这里圈不了：需 6×5 空地（避开山水树和已有地块）");
}
const inMyPlot = (x, y) => S.plots.some((p) => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h);

/* ── 新的一天 ── */
function newDay() {
  S.day++; S.coins += 50; log(`🌅 第${S.day}天。镇里结了昨日委托酬劳 +50币`);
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
    r.slotT = null; r.done = false; r.path = null;
  }
  S.chopped = {};
  save();
}
function currentSlot(r) {
  if (!Array.isArray(r.plan) || !r.plan.length) return { t: 0, act: "还没起床", at: [r.x, r.y] };
  let s = r.plan[0];
  for (const p of r.plan) if (p.t <= S.time) s = p;
  if (s.t !== r.slotT) { r.slotT = s.t; r.done = false; }
  return s;
}

/* ── 模拟 tick：500ms = 游戏内10分钟 ── */
function tick() {
  S.time += 10;
  if (S.time >= 1320) { S.time = 360; newDay(); }
  for (const r of S.residents) {
    const slot = currentSlot(r);
    if (slot.act === "睡觉") continue;
    if (!r.path || !r.path.length) {
      if (r.x !== slot.at[0] || r.y !== slot.at[1]) {
        r.path = findPath(r.x, r.y, slot.at[0], slot.at[1]) || [];
      } else if (!r.done) {
        r.done = true;
        if (slot.gain) { r.money += slot.gain; log(`💰 ${slot.txt}${slot.gain}币`); }
        else if (slot.cost) { r.money -= slot.cost; log(`🛒 ${slot.txt}${slot.cost}币`); }
        else log(`🚶 ${slot.txt}`);
        const delta = slot.gain ? ` +${slot.gain}币` : slot.cost ? ` -${slot.cost}币` : "";
        r.events.push(`${fmtTime(S.time)} ${slot.act}${delta}`);
        if (r.events.length > 8) r.events.shift();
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

/* ── 渲染（相机跟随，只画视口）── */
const COLORS = { 0: "#7fb069", 1: "#4a90c2", 2: "#3e7d3a", 3: "#c9b27c" };
function cam() {
  return {
    x: Math.max(0, Math.min(S.player.x - (VIEW >> 1), 1e9)),
    y: Math.max(0, Math.min(S.player.y - (VIEW >> 1), 1e9)),
  };
}
function draw() {
  const c = cam();
  for (let vy = 0; vy <= VIEW; vy++) for (let vx = 0; vx <= VIEW; vx++) {
    const wx = c.x + vx, wy = c.y + vy;
    const t = tileAt(wx, wy);
    ctx.fillStyle = COLORS[t];
    ctx.fillRect(vx * TILE, vy * TILE, TILE, TILE);
    if (t === 0 && (wx + wy) % 2) { ctx.fillStyle = "rgba(255,255,255,.06)"; ctx.fillRect(vx * TILE, vy * TILE, TILE, TILE); }
    if (t === 2) emoji("🌲", vx, vy);
    if (t === 1 && hash(wx * 3, wy * 5) < 0.15) emoji("🐟", vx, vy);
  }
  // 我的地块围栏
  for (const p of S.plots) {
    ctx.strokeStyle = "rgba(139,90,43,.9)"; ctx.lineWidth = 3; ctx.setLineDash([6, 4]);
    ctx.strokeRect((p.x - c.x) * TILE + 2, (p.y - c.y) * TILE + 2, p.w * TILE - 4, p.h * TILE - 4);
    ctx.setLineDash([]);
  }
  for (const b of S.buildings) emoji(content.buildings.find((d) => d.id === b.id).emoji, b.x - c.x, b.y - c.y);
  for (const r of S.residents) {
    emoji(r.emoji, r.x - c.x, r.y - c.y);
    ctx.font = "10px sans-serif"; ctx.textAlign = "center"; ctx.fillStyle = "#171717";
    ctx.fillText(r.name, (r.x - c.x) * TILE + TILE / 2, (r.y - c.y) * TILE - 2);
  }
  emoji("🧑", S.player.x - c.x, S.player.y - c.y);
}
function emoji(e, x, y) {
  ctx.font = `${TILE - 6}px serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(e, x * TILE + TILE / 2, y * TILE + TILE / 2 + 2);
}

/* ── 交互：点击移动 / 圈地 / 建造 / 采药 / 聊天 ── */
let buildSel = null;
cv.addEventListener("click", (e) => {
  const c = cam();
  const r = cv.getBoundingClientRect();
  const k = cv.width / r.width; // 画布被 CSS 缩放时换算回格子坐标
  const x = c.x + Math.floor((e.clientX - r.left) * k / TILE);
  const y = c.y + Math.floor((e.clientY - r.top) * k / TILE);
  const res = S.residents.find((q) => q.x === x && q.y === y);
  if (res) { openChat(res); return; }
  if (buildSel) {
    if (!inMyPlot(x, y)) return flash("只能建在自己的地块内（先圈地）");
    if (!walkable(x, y)) return flash("这里放不下");
    const def = content.buildings.find((b) => b.id === buildSel);
    if (S.coins < def.price) return flash("金币不够！去采药赚点吧");
    S.coins -= def.price; S.buildings.push({ id: def.id, x, y });
    log(`🔨 建成了 ${def.name}（-${def.price}币）`);
    buildSel = null; document.querySelectorAll(".bbtn").forEach((b) => b.classList.remove("on"));
    save(); draw(); updateHud(); return;
  }
  if (tileAt(x, y) === 2) {
    if (Math.abs(x - S.player.x) + Math.abs(y - S.player.y) > 2) return flash("太远了，先走过去");
    const k = x + "," + y;
    if (S.chopped[k]) return flash("这丛今天采过了");
    S.chopped[k] = 1; S.coins += 8; log("🌿 采药 +8币");
    save(); updateHud(); return;
  }
  const path = findPath(S.player.x, S.player.y, x, y);
  if (path) S.playerPath = path; else flash("过不去");
});
// 键盘移动
const KEYS = { ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0], w: [0,-1], s: [0,1], a: [-1,0], d: [1,0] };
const held = new Set();
addEventListener("keydown", (e) => { if (KEYS[e.key] && document.activeElement.tagName !== "INPUT") { held.add(e.key); e.preventDefault(); } });
addEventListener("keyup", (e) => held.delete(e.key));
setInterval(() => {
  // 键盘优先，其次点击路径
  for (const k of held) {
    const [dx, dy] = KEYS[k];
    if (walkable(S.player.x + dx, S.player.y + dy)) { S.player.x += dx; S.player.y += dy; S.playerPath = null; draw(); return; }
  }
  if (S.playerPath && S.playerPath.length) {
    const [nx, ny] = S.playerPath.shift(); S.player.x = nx; S.player.y = ny; draw();
  }
}, 160);

/* ── 对话（scene=town）── */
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

/* ── HUD ── */
function fmtTime(t) { return `${String((t / 60) | 0).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; }
function updateHud() {
  $("clock").textContent = `第${S.day}天 ${fmtTime(S.time)}`;
  $("coins").textContent = S.coins;
  $("credits").textContent = credits;
  $("pname").textContent = PNAME;
  $("pos").textContent = `(${S.player.x},${S.player.y})`;
  $("plotN").textContent = S.plots.length;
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
$("claimBtn").addEventListener("click", claimPlot);

/* ── 标签页 ── */
document.querySelectorAll(".tabs button").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b === btn));
  document.querySelectorAll(".tabp").forEach((p) => p.classList.toggle("on", p.id === "tab-" + btn.dataset.tab));
}));
$("chatClose").addEventListener("click", () => $("chatPanel").classList.remove("show"));

/* ── 云端：玩家身份 + 云存档 + 任务板（阶段2）── */
let PID = localStorage.getItem("pt-pid");
if (!PID) {
  PID = (crypto.randomUUID) ? crypto.randomUUID() : "p" + Date.now() + Math.random().toString(36).slice(2);
  localStorage.setItem("pt-pid", PID);
}
let PNAME = localStorage.getItem("pt-name") || "";
let credits = 100, cloudOK = false, dirty = false;

async function api(path, opts) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error((d && d.error) || "HTTP " + r.status);
  return d;
}
function setCloud(t) { $("cloud").textContent = t; }

/* ── 存档：本地即时 + 云端防抖同步 ── */
function save() {
  localStorage.setItem("pixel-town-v2", JSON.stringify(S));
  dirty = true;
}
function load() { try { return JSON.parse(localStorage.getItem("pixel-town-v2")); } catch { return null; } }
setInterval(async () => {
  if (!dirty || !cloudOK) return;
  dirty = false;
  try {
    const d = await api("/api/player", { method: "PUT", body: JSON.stringify({ pid: PID, save: S, coins: S.coins }) });
    credits = d.credits; updateHud();
    setCloud("已同步");
  } catch { dirty = true; setCloud("离线(本地存档)"); }
}, 5000);
addEventListener("beforeunload", () => {
  if (dirty && cloudOK) {
    fetch("/api/player", {
      method: "PUT", headers: { "Content-Type": "application/json" }, keepalive: true,
      body: JSON.stringify({ pid: PID, save: S, coins: S.coins }),
    }).catch(() => {});
  }
});

/* ── 任务板 ── */
const QST = { open: "🟡待接", in_progress: "🔵进行中", completed: "✅已完成" };
async function refreshQuests() {
  try {
    const d = await api("/api/quests");
    renderQuests(d.quests || []);
  } catch { $("questList").innerHTML = '<div class="qempty">任务板暂不可用</div>'; }
}
function renderQuests(list) {
  $("questList").innerHTML = list.map((q) => {
    const mine = q.issuer === PID, asg = q.assignee === PID;
    let btns = "";
    if (q.status === "open") {
      btns = `<button class="gold" data-a="accept" data-id="${q.id}">${mine ? "自己完成" : "接下任务"}</button>`;
      if (mine) btns += `<button data-a="cancel" data-id="${q.id}">取消退赏</button>`;
    } else if (q.status === "in_progress" && asg) {
      btns = `<button class="gold" data-a="complete" data-id="${q.id}">交付领赏</button><button data-a="abandon" data-id="${q.id}">放弃(-10信义)</button>`;
    }
    const note = (q.params && q.params.note) || "";
    return `<div class="qitem">【${q.kind}】${note}<br><i>${q.issuer_name} 悬赏 ${q.reward}币 · ${QST[q.status] || q.status}${q.assignee_name ? " · 接单:" + q.assignee_name : ""}</i><div class="qbtns">${btns}</div></div>`;
  }).join("") || '<div class="qempty">暂无委托，来发第一单吧</div>';
}
$("questList").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  try {
    const d = await api("/api/quest/" + b.dataset.a, { method: "POST", body: JSON.stringify({ pid: PID, id: b.dataset.id }) });
    if (typeof d.coins === "number") S.coins = d.coins;
    if (typeof d.credits === "number") credits = d.credits;
    save(); updateHud();
    const msg = { accept: "📌 已接下任务", complete: `🎉 交付成功，领到赏金！现${d.coins}币`, cancel: "↩️ 已取消委托，赏金退回", abandon: "😔 放弃了任务，信义-10" }[b.dataset.a];
    if (msg) log(msg);
    refreshQuests();
  } catch (err) { flash("操作失败：" + err.message); }
});
$("qPost").addEventListener("click", async () => {
  const note = $("qNote").value.trim();
  const reward = Number($("qReward").value) || 0;
  if (!note) return flash("写句任务说明吧");
  if (S.coins < reward) return flash("金币不够发赏金，先去采药");
  try {
    const d = await api("/api/quests", { method: "POST", body: JSON.stringify({ pid: PID, kind: $("qKind").value, note, reward }) });
    S.coins = d.coins; save(); updateHud();
    $("qNote").value = "";
    log(`📋 发布委托「${note}」，${reward}币已云端托管`);
    refreshQuests();
  } catch (err) { flash("发布失败：" + err.message); }
});
setInterval(refreshQuests, 30000);

/* ── 启动 ── */
function makeResidents() {
  return content.npcs.map((n) => ({ id: n.id, name: n.name, emoji: n.emoji, job: n.job, x: n.home[0], y: n.home[1] + 1, money: 80 + rnd(60), plan: [], events: [], path: null, done: false, slotT: null }));
}
function sanitize(s) { // 修复云端旧档缺字段，避免启动崩溃黑屏
  s.buildings = Array.isArray(s.buildings) ? s.buildings : [];
  s.plots = Array.isArray(s.plots) ? s.plots : [];
  s.chopped = s.chopped && typeof s.chopped === "object" ? s.chopped : {};
  s.player = s.player && typeof s.player.x === "number" ? s.player : { x: 8, y: 10 };
  if (!Array.isArray(s.residents) || !s.residents.length) s.residents = makeResidents();
  for (const r of s.residents) if (!Array.isArray(r.plan)) r.plan = [];
  return s;
}
(async function boot() {
  content = await (await fetch("./content.json")).json();
  S = load();
  if (S) sanitize(S);
  else {
    S = { day: 1, time: 360, coins: 120, buildings: [], plots: [], chopped: {},
      player: { x: 8, y: 10 }, playerPath: null, residents: makeResidents() };
  }
  // 云端身份：首次起名字号，之后自动登录
  if (!PNAME) {
    PNAME = prompt("给你的旅人起个名号（用于云存档和任务板）", "侠客" + (100 + rnd(900)));
    if (!PNAME) PNAME = "无名侠客";
    PNAME = PNAME.slice(0, 16);
    localStorage.setItem("pt-name", PNAME);
  }
  try {
    const me = await api("/api/join", { method: "POST", body: JSON.stringify({ pid: PID, name: PNAME }) });
    cloudOK = true; credits = me.credits;
    if (me.save && me.save.day) {
      S = sanitize(me.save); S.coins = me.coins; S.playerPath = null; // 云存档优先，换设备也能接着玩
      log("☁ 已从云端恢复存档");
    } else {
      await api("/api/player", { method: "PUT", body: JSON.stringify({ pid: PID, save: S, coins: S.coins }) });
      log("☁ 云存档已开通，你的小镇从此不丢");
    }
    setCloud("已同步");
  } catch {
    setCloud("离线(本地存档)");
    log("⚠ 云存档连不上，先本地玩，恢复后自动同步");
  }
  updateHud();
  buildMenu();
  log("🏘 无限大陆已就绪：方向键/WASD 移动，走到心仪空地按「圈地」，选建筑点地块建造，点居民聊天。");
  newDay();
  draw(); updateHud();
  refreshQuests();
  setInterval(tick, 500);
})();
})();
