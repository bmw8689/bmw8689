/* Nearby! 附近网友 —— 手机定位交友平台服务端(HTTP 轮询传输,兼容无 WebSocket 的部署环境) */
const path = require('path');
const express = require('express');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const NEAR_RADIUS_M = 800;        // “有人靠近”触发半径
const NOTIFY_COOLDOWN_MS = 60000; // 同一对用户提醒冷却
const BOT_MOVE_MS = 4000;         // 机器人移动间隔
const USER_TTL_MS = 30000;        // 真实用户超过 30s 未轮询视为离开

let nextId = 1;
const users = new Map();          // id -> user
const tokenIndex = new Map();     // token -> id
const lastNotify = new Map();     // "a|b" -> timestamp
let anchor = { lat: 31.2304, lng: 121.4737 }; // 默认上海人民广场
let anchorFromRealUser = false;

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/* ---------------- 机器人(让地图热闹起来) ---------------- */
const BOT_NAMES = [
  ['小满', '🍑', '女', 22, '爱喝奶茶,爱逛展,地图上的每个点都是我的美食雷达'],
  ['阿哲', '🎸', '男', 26, '街头吉他手,可能在任何公园角落唱歌'],
  ['柚子', '🍋', '女', 24, '摄影爱好者,专拍城市黄昏和流浪猫'],
  ['大熊', '🐻', '男', 28, '骑行爱好者,周末环湖,求搭子'],
  ['琪琪', '🎀', '女', 21, '大学生,剧本杀/密室逃脱十级玩家'],
  ['老周', '☕', '男', 31, '咖啡师,开着一辆移动咖啡车,看到我就来蹭杯'],
  ['喵喵', '🐱', '女', 23, '猫奴,家里五只猫,欢迎来撸'],
  ['阿森', '🏀', '男', 25, '野球局常年在线,缺人就喊我'],
  ['朵朵', '🌸', '女', 27, '花艺师,相信浪漫的人终会相遇'],
  ['Kiko', '🎮', '男', 20, '游戏宅,线下也宅,但愿意为你出门'],
  ['南南', '🧣', '女', 29, '旅行编辑,走过 43 个城市,下一站是你附近'],
  ['小麦', '🌾', '男', 24, '健身教练,也教你好好吃饭'],
  ['泡芙', '🍰', '女', 22, '甜品店老板娘,新店试吃员招募中'],
  ['阿飞', '🛹', '男', 19, '滑板少年,广场见,记得给我让路(不是)'],
];
const BOT_POSTS = [
  '今天下午在附近咖啡馆,有拼桌的吗 ☕',
  '刚跑完 5 公里,求推荐附近好吃的!',
  '在附近的公园拍到了超美的日落 🌇',
  '周末市集摆摊,路过记得来找我玩',
  '有没有人和我一样,喜欢在地图上乱逛 🗺️',
  '新学会了一首歌,想找个地方唱给路人听',
  '捡到一只橘猫,它说它住这附近 🐈',
];
const BOT_GREETINGS = [
  '嗨!你也在这附近呀 👋',
  '哈喽,看到你离我好近!',
  '你好呀~要不要一起喝杯奶茶?',
  '嗨!我正在找附近的人玩,你来啦',
  '收到你的招呼啦,好开心 😄',
];

function distM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function makeBots() {
  for (const [nick, avatar, gender, age, bio] of BOT_NAMES) {
    const ang = rand(0, Math.PI * 2), r = rand(200, 2500);
    const u = {
      id: nextId++, isBot: true, nick, avatar, gender, age, bio,
      online: Math.random() > 0.25,
      lat: anchor.lat + (r * Math.cos(ang)) / 111320,
      lng: anchor.lng + (r * Math.sin(ang)) / (111320 * Math.cos(anchor.lat * Math.PI / 180)),
      heading: rand(0, Math.PI * 2),
      outbox: [],
      posts: Array.from({ length: 2 + Math.floor(rand(0, 3)) }, () => ({
        text: pick(BOT_POSTS), ts: Date.now() - rand(0, 86400000 * 3),
      })),
      photos: Array.from({ length: 3 + Math.floor(rand(0, 3)) }, () => ({
        emoji: pick(['🌆', '🌇', '🐈', '🍰', '🎸', '☕', '🌸', '🛹', '🏀', '📷', '🎮', '🚲']),
        hue: Math.floor(rand(0, 360)),
      })),
    };
    users.set(u.id, u);
  }
}
makeBots();

function reAnchorBots(lat, lng) {
  if (anchorFromRealUser) return;
  anchorFromRealUser = true;
  const dLat = lat - anchor.lat, dLng = lng - anchor.lng;
  for (const u of users.values()) if (u.isBot) { u.lat += dLat; u.lng += dLng; }
  anchor = { lat, lng };
}

/* ---------------- 数据接口 ---------------- */
function publicUser(u) {
  return {
    id: u.id, nick: u.nick, avatar: u.avatar, gender: u.gender, age: u.age,
    bio: u.bio, online: u.online, lat: u.lat, lng: u.lng,
    isBot: !!u.isBot, posts: u.posts, photos: u.photos,
  };
}
function snapshot() { return [...users.values()].map(publicUser); }
function drain(u) { const e = u.outbox; u.outbox = []; return e; }

app.post('/api/login', (req, res) => {
  const m = req.body || {};
  const u = {
    id: nextId++, isBot: false,
    token: Math.random().toString(36).slice(2) + Date.now().toString(36),
    nick: String(m.nick || '路人').slice(0, 12),
    avatar: m.avatar || '😎',
    gender: m.gender || '保密', age: m.age || null,
    bio: m.bio || '这个人很懒,还没写简介',
    online: true, lat: anchor.lat, lng: anchor.lng,
    lastSeen: Date.now(), outbox: [],
    posts: [], photos: [
      { emoji: '🌃', hue: 210 }, { emoji: '🌊', hue: 180 }, { emoji: '✨', hue: 45 },
    ],
  };
  users.set(u.id, u);
  tokenIndex.set(u.token, u.id);
  res.json({ token: u.token, me: publicUser(u), users: snapshot(), events: [] });
});

app.post('/api/sync', (req, res) => {
  const m = req.body || {};
  const id = tokenIndex.get(m.token);
  const me = id != null ? users.get(id) : null;
  if (!me) return res.status(401).json({ error: 'session_expired' });
  me.lastSeen = Date.now();

  if (typeof m.lat === 'number' && typeof m.lng === 'number') {
    me.lat = m.lat; me.lng = m.lng;
    reAnchorBots(m.lat, m.lng);
  }
  if (typeof m.online === 'boolean') me.online = m.online;
  if (m.bio) me.bio = String(m.bio).slice(0, 60);
  if (m.avatar) me.avatar = String(m.avatar).slice(0, 8);
  if (m.post) {
    const text = String(m.post).slice(0, 140);
    if (text) {
      me.posts.unshift({ text, ts: Date.now() });
      if (me.posts.length > 20) me.posts.pop();
    }
  }
  if (m.wave) {
    const target = users.get(m.wave);
    if (target && target.id !== me.id) {
      if (target.isBot) {
        setTimeout(() => {
          if (target.online) me.outbox.push({
            type: 'wave_reply', from: publicUser(target), text: pick(BOT_GREETINGS),
          });
        }, 800 + Math.random() * 2500);
      } else {
        target.outbox.push({ type: 'wave', from: publicUser(me) });
      }
    }
  }

  res.json({ users: snapshot(), events: drain(me) });
});

/* ---------------- 定时任务:机器人漫游 + 靠近检测 ---------------- */
setInterval(() => {
  for (const u of users.values()) {
    if (!u.isBot || !u.online) continue;
    u.heading += rand(-0.9, 0.9);
    const step = rand(30, 160); // 米
    u.lat += (step * Math.cos(u.heading)) / 111320;
    u.lng += (step * Math.sin(u.heading)) / (111320 * Math.cos(u.lat * Math.PI / 180));
    if (Math.random() < 0.02) u.online = false; // 偶尔下线,真实感
  }
  if (Math.random() < 0.15) {
    const offline = [...users.values()].filter((u) => u.isBot && !u.online);
    if (offline.length) pick(offline).online = true;
  }
}, BOT_MOVE_MS);

setInterval(() => {
  // 清理离开的真实用户
  for (const u of users.values()) {
    if (!u.isBot && Date.now() - u.lastSeen > USER_TTL_MS) {
      users.delete(u.id); tokenIndex.delete(u.token);
    }
  }
  const list = [...users.values()];
  for (const a of list) {
    if (a.isBot || !a.online) continue;
    for (const b of list) {
      if (b.id === a.id || !b.online) continue;
      const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      const last = lastNotify.get(key) || 0;
      const d = distM(a, b);
      if (d <= NEAR_RADIUS_M && Date.now() - last > NOTIFY_COOLDOWN_MS) {
        lastNotify.set(key, Date.now());
        a.outbox.push({ type: 'nearby', who: publicUser(b), dist: Math.round(d) });
      }
    }
  }
}, 2000);

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`Nearby! running on port ${PORT}`));
