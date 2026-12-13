/* Nearby! 前端逻辑 */
const $ = (id) => document.getElementById(id);
const AVATARS = ['😎','🦊','🐼','🦄','🐸','🐹','🐯','🐨','🌻','🍉','🚀','🎧','⚽','🎨','🍜','🌙'];

let token = null, me = null, usersMap = new Map(), markers = new Map();
let myPos = null, map = null, meMarker = null, firstFix = true;
let viewedId = null, pending = {}, polling = false;

/* ---------- 登录页 ---------- */
let chosenAvatar = AVATARS[0];
AVATARS.forEach((a, i) => {
  const b = document.createElement('button');
  b.textContent = a; if (i === 0) b.classList.add('sel');
  b.onclick = () => { document.querySelectorAll('.avatar-picker button').forEach(x => x.classList.remove('sel')); b.classList.add('sel'); chosenAvatar = a; };
  $('avatarPicker').appendChild(b);
});

$('loginBtn').onclick = async () => {
  const nick = $('nick').value.trim() || '路人' + Math.floor(Math.random() * 999);
  const r = await api('/api/login', {
    nick, avatar: chosenAvatar,
    gender: $('gender').value,
    age: parseInt($('age').value) || null,
    bio: $('bio').value.trim(),
  });
  if (!r) return toast('⚠️ 登录失败', '网络异常,请重试');
  token = r.token; me = r.me;
  enterMain();
  onState(r.users);
  handleEvents(r.events);
};

/* ---------- HTTP 轮询 ---------- */
async function api(url, body) {
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (res.status === 401) { // 会话过期,自动重新登录
      const r2 = await api('/api/login', { nick: me.nick, avatar: me.avatar });
      if (r2) { token = r2.token; me = r2.me; return r2; }
    }
    return await res.json();
  } catch { return null; }
}

function startPolling() {
  setInterval(async () => {
    if (polling) return;
    polling = true;
    const payload = { token, ...pending };
    pending = {};
    const r = await api('/api/sync', payload);
    polling = false;
    if (r && r.users) { onState(r.users); handleEvents(r.events); }
  }, 2000);
}

function handleEvents(events) {
  for (const e of events || []) {
    if (e.type === 'nearby') onNearby(e.who, e.dist);
    else if (e.type === 'wave') onWave(e.from);
    else if (e.type === 'wave_reply') onWave(e.from, e.text);
  }
}

function enterMain() {
  $('login').classList.add('hidden');
  $('main').classList.remove('hidden');
  $('meBtn').textContent = me.avatar;
  initMap();
  startGeo();
  startPolling();
  $('onlineToggle').onchange = (e) => { pending.online = e.target.checked; };
  $('meBtn').onclick = () => openProfile(me.id);
  $('locateFab').onclick = () => { if (myPos) map.flyTo([myPos.lat, myPos.lng], 15, { duration: .8 }); };
}

/* ---------- 地图 ---------- */
function initMap() {
  map = L.map('map', { zoomControl: false, attributionControl: false }).setView([31.2304, 121.4737], 14);
  addTileWithFallback();
  L.control.zoom({ position: 'topright' }).addTo(map);
}

/* 多源瓦片自动切换:高德 → Esri → OSM → Carto */
const TILE_SOURCES = [
  { url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', subdomains: ['1','2','3','4'] },
  { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}' },
  { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' },
  { url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', subdomains: 'abcd' },
];
let tileIdx = 0, tileLayer = null, tileErrCount = 0;
function addTileWithFallback() {
  if (tileLayer) { map.removeLayer(tileLayer); tileLayer = null; }
  const src = TILE_SOURCES[tileIdx % TILE_SOURCES.length];
  tileErrCount = 0;
  tileLayer = L.tileLayer(src.url, { maxZoom: 19, subdomains: src.subdomains || 'abc', attribution: '© 地图数据' }).addTo(map);
  tileLayer.on('tileerror', () => {
    if (++tileErrCount >= 6 && tileIdx < TILE_SOURCES.length - 1) { tileIdx++; addTileWithFallback(); }
  });
  tileLayer.on('tileload', () => { tileErrCount = 0; });
}

function avatarIcon(u, isMe) {
  const cls = `marker-avatar ${isMe ? 'me pulse' : ''} ${u.online ? '' : 'offline'}`;
  const html = `<div class="${cls}">${u.avatar}${u.online && !isMe ? '<i class="dot"></i>' : ''}</div><div class="marker-label">${isMe ? '我' : esc(u.nick)}</div>`;
  return L.divIcon({ html, className: '', iconSize: [40, 56], iconAnchor: [20, 20] });
}

function onState(list) {
  usersMap = new Map(list.map(u => [u.id, u]));
  const online = list.filter(u => u.online && u.id !== me.id).length;
  $('onlineCount').textContent = `在线 ${online + (me.online ? 1 : 0)}`;

  for (const u of list) {
    if (u.id === me.id) continue;
    let mk = markers.get(u.id);
    if (!mk) {
      mk = L.marker([u.lat, u.lng], { icon: avatarIcon(u, false) }).addTo(map);
      mk.on('click', () => openProfile(u.id));
      markers.set(u.id, mk);
    } else {
      mk.setLatLng([u.lat, u.lng]);
      mk.setIcon(avatarIcon(u, false));
    }
  }
  // 移除已消失的用户
  for (const [id, mk] of markers) if (!usersMap.has(id)) { map.removeLayer(mk); markers.delete(id); }

  updateMeMarker();
  renderNearList();
}

function updateMeMarker() {
  if (!myPos) return;
  const self = { ...me, lat: myPos.lat, lng: myPos.lng, online: $('onlineToggle').checked };
  if (!meMarker) {
    meMarker = L.marker([self.lat, self.lng], { icon: avatarIcon(self, true), zIndexOffset: 1000 }).addTo(map);
    meMarker.on('click', () => openProfile(me.id));
  } else {
    meMarker.setLatLng([self.lat, self.lng]);
    meMarker.setIcon(avatarIcon(self, true));
  }
}

/* ---------- 定位 ---------- */
function startGeo() {
  if (!navigator.geolocation) return;
  navigator.geolocation.watchPosition(
    (pos) => {
      myPos = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      Object.assign(pending, myPos);
      updateMeMarker();
      if (firstFix) { firstFix = false; map.flyTo([myPos.lat, myPos.lng], 14, { duration: 1 }); }
    },
    (err) => {
      if (firstFix) {
        firstFix = false;
        toast('📡 未获取到定位', '请在浏览器设置中允许定位,当前显示默认城市', null, 5000);
      }
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
}

/* ---------- 附近的人列表 ---------- */
function distTo(u) {
  if (!myPos) return null;
  const R = 6371000, rad = Math.PI / 180;
  const s = Math.sin((u.lat - myPos.lat) * rad / 2) ** 2 +
    Math.cos(myPos.lat * rad) * Math.cos(u.lat * rad) * Math.sin((u.lng - myPos.lng) * rad / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function fmtDist(d) { return d == null ? '' : d < 1000 ? `${Math.round(d)}m` : `${(d / 1000).toFixed(1)}km`; }

function renderNearList() {
  const arr = [...usersMap.values()]
    .filter(u => u.online && u.id !== me.id && myPos)
    .map(u => ({ u, d: distTo(u) }))
    .sort((a, b) => a.d - b.d).slice(0, 12);
  $('nearCount').textContent = arr.length ? `· ${arr.length} 人` : '';
  $('nearList').innerHTML = arr.length
    ? arr.map(({ u, d }) => `
        <div class="near-item ${d < 800 ? 'close' : ''}" data-id="${u.id}">
          <div class="n-ava">${u.avatar}</div>
          <div class="n-name">${esc(u.nick)}</div>
          <div class="n-dist">${fmtDist(d)}</div>
        </div>`).join('')
    : '<div class="near-empty">暂无在线的附近网友,开启定位试试 🧭</div>';
  $('nearList').querySelectorAll('.near-item').forEach(el =>
    el.onclick = () => openProfile(parseInt(el.dataset.id)));
}

/* ---------- 靠近提醒 ---------- */
function onNearby(who, dist) {
  if (!me.online) return;
  $('toastAvatar').textContent = who.avatar;
  $('toastTitle').textContent = `⚡ ${who.nick} 就在你附近!`;
  $('toastSub').textContent = `距离约 ${fmtDist(dist)} · 点击查看 TA 的资料`;
  $('toast').classList.remove('hidden');
  $('toastBtn').onclick = () => { $('toast').classList.add('hidden'); openProfile(who.id); };
  clearTimeout(onNearby._t);
  onNearby._t = setTimeout(() => $('toast').classList.add('hidden'), 8000);
  if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
  beep();
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = 880; g.gain.value = .08;
    o.start(); o.stop(ctx.currentTime + .15);
  } catch {}
}

function toast(title, sub, _, dur = 4000) {
  $('toastAvatar').textContent = 'ℹ️';
  $('toastTitle').textContent = title;
  $('toastSub').textContent = sub;
  $('toastBtn').style.display = 'none';
  $('toast').classList.remove('hidden');
  setTimeout(() => { $('toast').classList.add('hidden'); $('toastBtn').style.display = ''; }, dur);
}

/* ---------- 招呼 ---------- */
function onWave(from, text) {
  const d = distTo(from) ?? 300;
  const el = document.createElement('div');
  el.className = 'wave-pop';
  el.style.left = '50%'; el.style.top = '120px'; el.style.transform = 'translateX(-50%)';
  el.innerHTML = `${from.avatar} <b>${esc(from.nick)}</b>:${esc(text || '嗨,你好呀 👋')}`;
  document.body.appendChild(el);
  if (navigator.vibrate) navigator.vibrate(80);
  setTimeout(() => el.remove(), 6000);
}

/* ---------- 资料弹层 ---------- */
function openProfile(id) {
  const u = id === me.id ? { ...me, lat: myPos?.lat, lng: myPos?.lng } : usersMap.get(id);
  if (!u) return;
  viewedId = id;
  const isMe = id === me.id;
  $('pAvatar').textContent = u.avatar;
  $('pNick').textContent = u.nick + (isMe ? '(我)' : '');
  $('pMeta').textContent = `${u.gender || ''} ${u.age ? u.age + '岁' : ''} ${isMe ? '' : u.online ? '🟢 在线' : '⚪ 离线'}`.trim();
  const d = isMe ? null : (myPos ? distTo(u) : null);
  $('pDist').textContent = d != null ? fmtDist(d) : '';
  $('pBio').textContent = u.bio || '';
  $('waveBtn').classList.toggle('hidden', isMe);
  $('navBtn').classList.toggle('hidden', isMe || d == null);
  $('myPostArea').classList.toggle('hidden', !isMe);
  $('pPhotos').innerHTML = (u.photos || []).map(p =>
    `<div class="photo-card" style="background:linear-gradient(135deg,hsl(${p.hue},70%,65%),hsl(${(p.hue + 50) % 360},70%,55%))">${p.emoji}</div>`).join('')
    || '<div class="near-empty">还没有照片</div>';
  $('pPosts').innerHTML = (u.posts || []).map(p =>
    `<div class="post">${esc(p.text)}<span class="post-time">${timeAgo(p.ts)}</span></div>`).join('')
    || `<div class="near-empty">${isMe ? '发第一条动态,让附近的人看到你 ✨' : 'TA 还没有动态'}</div>`;
  $('profile').classList.remove('hidden');
}

$('profileClose').onclick = () => $('profile').classList.add('hidden');
$('profile').addEventListener('click', (e) => { if (e.target === $('profile')) $('profile').classList.add('hidden'); });

$('waveBtn').onclick = () => { pending.wave = viewedId; $('waveBtn').textContent = '已送达 ✅'; setTimeout(() => $('waveBtn').textContent = '👋 打个招呼', 2500); };
$('navBtn').onclick = () => { const u = usersMap.get(viewedId); if (u) map.flyTo([u.lat, u.lng], 16, { duration: 1.2 }); $('profile').classList.add('hidden'); };
$('postBtn').onclick = () => {
  const t = $('postInput').value.trim();
  if (!t) return;
  pending.post = t;
  $('postInput').value = '';
  me.posts = me.posts || []; me.posts.unshift({ text: t, ts: Date.now() });
  openProfile(me.id);
};

/* ---------- 工具 ---------- */
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function timeAgo(ts) {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return '刚刚'; if (m < 60) return m + ' 分钟前';
  if (m < 1440) return Math.floor(m / 60) + ' 小时前';
  return Math.floor(m / 1440) + ' 天前';
}
