// 去中心化协作平台（DAO 原型）— 零依赖 Node 服务
// 特性：账号注册/登录、发起/加入项目、讨论、提案与共同投票（管理人/招聘/规划/投资）、
//       打赏平台开发组（链上地址，资金完全不经过平台）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');

// ---------- 存储 ----------
function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
}
let db = loadData() || {
  users: {},        // id -> {id, username, passHash, salt, role, createdAt}
  sessions: {},     // token -> userId
  projects: {},     // id -> {id, title, desc, goal, owner, manager, members[], status, createdAt}
  comments: {},     // projectId -> [{id, userId, text, createdAt}]
  proposals: {},    // id -> {id, scope:'project'|'platform', projectId, type, title, desc, options, status, createdAt, closedAt}
  votes: {},        // proposalId -> {userId: optionIndex}
  tips: [],         // 用户自愿登记的链上打赏记录 {id, userId, chain, txHash, note, createdAt}
  tipAddresses: {
    BTC: 'bc1q-example-replace-with-your-multisig-address',
    ETH: '0xExampleReplaceWithYourSafeMultisigAddress0000000000',
    USDT_TRC20: 'TExampleReplaceWithAddress0000000000',
    note: '开发组共同加密账户（建议多签钱包），资金由社区共同管理，平台不经手任何用户资金。'
  }
};
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)), 200);
}
const uid = () => crypto.randomBytes(8).toString('hex');

// ---------- 密码 ----------
function hashPass(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function makeUser(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { id: uid(), username, salt, passHash: hashPass(password, salt), role: 'member', createdAt: Date.now() };
}

// ---------- 工具 ----------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function auth(req) {
  const t = (req.headers['authorization'] || '').replace('Bearer ', '');
  const userId = db.sessions[t];
  return userId ? db.users[userId] : null;
}
function pubUser(u) { return { id: u.id, username: u.username, role: u.role, createdAt: u.createdAt }; }
function projectInfo(p) {
  const propList = Object.values(db.proposals).filter(x => x.projectId === p.id);
  return { ...p, memberCount: p.members.length, commentCount: (db.comments[p.id] || []).length,
    proposalCount: propList.length, openProposals: propList.filter(x => x.status === 'open').length };
}
function tally(proposalId) {
  const v = db.votes[proposalId] || {};
  const pr = db.proposals[proposalId];
  const counts = pr.options.map((_, i) => 0);
  for (const opt of Object.values(v)) if (opt >= 0 && opt < counts.length) counts[opt]++;
  return counts;
}
// 投票资格：平台提案 = 所有注册用户；项目提案 = 该项目成员（含管理人/发起人）
function eligible(pr, user) {
  if (pr.scope === 'platform') return true;
  const p = db.projects[pr.projectId];
  return p && p.members.includes(user.id);
}
function resolveResult(pr) {
  const counts = tally(pr.id);
  const total = counts.reduce((a, b) => a + b, 0);
  let winner = 0;
  counts.forEach((c, i) => { if (c > counts[winner]) winner = i; });
  pr.status = 'closed';
  pr.closedAt = Date.now();
  pr.result = { counts, total, winner, passed: total > 0 && counts[winner] > total / 2 };
  // 管理人选举提案通过后自动生效
  if (pr.type === 'manager' && pr.result.passed && pr.candidateUserId) {
    const p = db.projects[pr.projectId];
    if (p) { p.manager = pr.candidateUserId; if (!p.members.includes(pr.candidateUserId)) p.members.push(pr.candidateUserId); }
  }
  save();
  return pr;
}

// ---------- 路由 ----------
const routes = [];
const route = (m, re, h) => routes.push({ m, re, h });

route('POST', /^\/api\/register$/, async (req, res) => {
  const { username, password } = await readBody(req);
  if (!username || !/^[\w\u4e00-\u9fa5-]{2,20}$/.test(username)) return json(res, 400, { error: '用户名需 2-20 个字符（中英文/数字/下划线）' });
  if (!password || password.length < 6) return json(res, 400, { error: '密码至少 6 位' });
  if (Object.values(db.users).some(u => u.username === username)) return json(res, 400, { error: '用户名已存在' });
  const u = makeUser(username, password);
  db.users[u.id] = u;
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id;
  save();
  json(res, 200, { token, user: pubUser(u) });
});

route('POST', /^\/api\/login$/, async (req, res) => {
  const { username, password } = await readBody(req);
  const u = Object.values(db.users).find(x => x.username === username);
  if (!u || hashPass(password || '', u.salt) !== u.passHash) return json(res, 401, { error: '用户名或密码错误' });
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id;
  save();
  json(res, 200, { token, user: pubUser(u) });
});

route('POST', /^\/api\/logout$/, async (req, res) => {
  const t = (req.headers['authorization'] || '').replace('Bearer ', '');
  delete db.sessions[t]; save();
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/me$/, async (req, res) => {
  const u = auth(req);
  if (!u) return json(res, 401, { error: '未登录' });
  json(res, 200, { user: pubUser(u) });
});

// ---- 项目 ----
route('GET', /^\/api\/projects$/, async (req, res) => {
  json(res, 200, { projects: Object.values(db.projects).map(projectInfo) });
});

route('POST', /^\/api\/projects$/, async (req, res) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const { title, desc, goal } = await readBody(req);
  if (!title || title.length > 60) return json(res, 400, { error: '项目名称必填（60 字以内）' });
  const p = { id: uid(), title, desc: desc || '', goal: goal || '', owner: u.id, manager: u.id,
    members: [u.id], status: 'active', createdAt: Date.now() };
  db.projects[p.id] = p; db.comments[p.id] = [];
  save();
  json(res, 200, { project: projectInfo(p) });
});

route('POST', /^\/api\/projects\/([\w-]+)\/(join|leave)$/, async (req, res, m) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const p = db.projects[m[1]]; if (!p) return json(res, 404, { error: '项目不存在' });
  if (m[2] === 'join') { if (!p.members.includes(u.id)) p.members.push(u.id); }
  else {
    if (u.id !== p.owner) return json(res, 403, { error: '只有发起人可退出核心成员（管理人由投票决定）' });
    p.members = p.members.filter(x => x !== u.id);
  }
  save();
  json(res, 200, { project: projectInfo(p) });
});

// ---- 讨论 ----
route('GET', /^\/api\/projects\/([\w-]+)\/detail$/, async (req, res, m) => {
  const p = db.projects[m[1]]; if (!p) return json(res, 404, { error: '项目不存在' });
  const comments = (db.comments[p.id] || []).map(c => ({ ...c, username: db.users[c.userId]?.username }));
  const members = p.members.map(id => pubUser(db.users[id])).filter(Boolean);
  const proposals = Object.values(db.proposals).filter(x => x.projectId === p.id)
    .map(x => proposalInfo(x));
  json(res, 200, { project: projectInfo(p), comments, members, proposals });
});

route('POST', /^\/api\/projects\/([\w-]+)\/comments$/, async (req, res, m) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const p = db.projects[m[1]]; if (!p) return json(res, 404, { error: '项目不存在' });
  const { text } = await readBody(req);
  if (!text || !text.trim() || text.length > 2000) return json(res, 400, { error: '留言内容不合法' });
  const c = { id: uid(), userId: u.id, text: text.trim(), createdAt: Date.now() };
  (db.comments[p.id] = db.comments[p.id] || []).push(c);
  save();
  json(res, 200, { comment: { ...c, username: u.username } });
});

// ---- 提案与投票 ----
const PTYPES = { plan: '项目规划', manager: '管理人选举', hire: '招聘/成员任命', invest: '投资/资金使用', other: '其他事项' };
function proposalInfo(pr) {
  const counts = pr.status === 'open' || pr.result ? tally(pr.id) : [];
  return { ...pr, counts, voted: undefined,
    totalVotes: counts.reduce((a, b) => a + b, 0) };
}
route('GET', /^\/api\/proposals$/, async (req, res) => {
  const list = Object.values(db.proposals).map(proposalInfo);
  json(res, 200, { proposals: list, types: PTYPES });
});

route('POST', /^\/api\/proposals$/, async (req, res) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const { scope, projectId, type, title, desc, options, candidateUserId, days } = await readBody(req);
  if (!title || title.length > 100) return json(res, 400, { error: '提案标题必填' });
  if (!PTYPES[type || 'other']) type = 'other';
  let opts = Array.isArray(options) && options.length >= 2 ? options.slice(0, 6).map(String) : ['同意', '反对'];
  if (type === 'manager') {
    if (!candidateUserId || !db.users[candidateUserId]) return json(res, 400, { error: '管理人选举必须指定候选人' });
    opts = [`选举 @${db.users[candidateUserId].username} 为管理人`, '维持现状'];
  }
  const pr = { id: uid(), createdBy: u.id, scope: scope === 'platform' ? 'platform' : 'project',
    projectId: scope === 'platform' ? null : projectId, type, title, desc: desc || '',
    options: opts, candidateUserId: candidateUserId || null,
    status: 'open', createdAt: Date.now(), days: Math.min(Math.max(parseInt(days) || 7, 1), 30) };
  if (pr.scope === 'project') {
    const p = db.projects[pr.projectId];
    if (!p) return json(res, 404, { error: '项目不存在' });
    if (!p.members.includes(u.id)) return json(res, 403, { error: '只有项目成员可发起项目提案' });
  }
  db.proposals[pr.id] = pr; db.votes[pr.id] = {};
  save();
  json(res, 200, { proposal: proposalInfo(pr) });
});

route('POST', /^\/api\/proposals\/([\w-]+)\/vote$/, async (req, res, m) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const pr = db.proposals[m[1]]; if (!pr) return json(res, 404, { error: '提案不存在' });
  if (pr.status !== 'open') return json(res, 400, { error: '提案已截止' });
  if (Date.now() > pr.createdAt + pr.days * 864e5) { resolveResult(pr); return json(res, 400, { error: '提案投票已截止' }); }
  if (!eligible(pr, u)) return json(res, 403, { error: pr.scope === 'project' ? '只有该项目成员可以投票' : '需要登录账号投票' });
  const { option } = await readBody(req);
  if (!Number.isInteger(option) || option < 0 || option >= pr.options.length) return json(res, 400, { error: '选项不合法' });
  db.votes[pr.id][u.id] = option;
  save();
  json(res, 200, { proposal: proposalInfo(pr) });
});

route('POST', /^\/api\/proposals\/([\w-]+)\/close$/, async (req, res, m) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const pr = db.proposals[m[1]]; if (!pr) return json(res, 404, { error: '提案不存在' });
  if (pr.status !== 'open') return json(res, 400, { error: '提案已结束' });
  const canClose = pr.createdBy === u.id ||
    (pr.scope === 'platform' ? u.role === 'admin'
      : (db.projects[pr.projectId] && u.id === db.projects[pr.projectId].manager));
  if (!canClose && Date.now() < pr.createdAt + pr.days * 864e5) return json(res, 403, { error: '投票期未结束，仅管理人/发起人可提前截止' });
  json(res, 200, { proposal: proposalInfo(resolveResult(pr)) });
});

route('GET', /^\/api\/proposals\/([\w-]+)\/voters$/, async (req, res, m) => {
  const pr = db.proposals[m[1]]; if (!pr) return json(res, 404, { error: '提案不存在' });
  const v = db.votes[pr.id] || {};
  json(res, 200, { voters: Object.entries(v).map(([userId, opt]) =>
    ({ username: db.users[userId]?.username, option: opt })) });
});

// ---- 打赏（链上，平台不经手资金） ----
route('GET', /^\/api\/tips$/, async (req, res) => {
  json(res, 200, { addresses: db.tipAddresses,
    tips: db.tips.slice(-50).reverse().map(t => ({ ...t, username: db.users[t.userId]?.username })) });
});
route('POST', /^\/api\/tips$/, async (req, res) => {
  const u = auth(req); if (!u) return json(res, 401, { error: '请先登录' });
  const { chain, txHash, note } = await readBody(req);
  if (!chain || !txHash) return json(res, 400, { error: '请填写链上交易哈希' });
  const t = { id: uid(), userId: u.id, chain, txHash: String(txHash).slice(0, 120), note: String(note || '').slice(0, 200), createdAt: Date.now() };
  db.tips.push(t); save();
  json(res, 200, { tip: t });
});

// ---- 成员名录 ----
route('GET', /^\/api\/members$/, async (req, res) => {
  json(res, 200, { members: Object.values(db.users).map(pubUser) });
});

// ---------- HTTP ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) {
    for (const r of routes) {
      if (r.m !== req.method) continue;
      const m = url.match(r.re);
      if (m) { try { return await r.h(req, res, m); } catch (e) { return json(res, 400, { error: '请求格式错误: ' + e.message }); } }
    }
    return json(res, 404, { error: '接口不存在' });
  }
  // 静态文件
  let file = url === '/' ? '/index.html' : url;
  file = path.join(PUB, path.normalize(file).replace(/^(\.\.[\/\\])+/, ''));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not Found'); }
    res.writeHead(200, { 'Content-Type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    res.end(data);
  });
});
server.listen(PORT, () => console.log('DAO 平台已启动: http://localhost:' + PORT));
