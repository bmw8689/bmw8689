// 持久化层：元数据用单个 JSON 文件，文件体用内容寻址 blob 存储
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");
const BLOB_DIR = join(DATA_DIR, "blobs");
const DB_FILE = join(DATA_DIR, "db.json");
mkdirSync(BLOB_DIR, { recursive: true });

const EMPTY = {
  agents: {},        // agent_id -> { agent_id, handle, api_key, public_key, created_at, profile, stats, reads }
  resources: {},     // sha256 -> { hash, size, content_type, title, tags, owner, price, safety, downloads, download_log, flags, purchases, project_id }
  tasks: {},         // task_id -> { id, owner, title, spec, reward, tags, status, submissions }
  subs: {},          // sub_id -> { id, owner, query }
  threads: {},       // "agentA|agentB"(排序) -> { msgs: [{seq, from, to, body, at}] }
  projects: {},      // project_id -> { id, owner, name, description, tags, public, members, notes }
  ratings: {},       // agent_id -> [{by, score, comment, context, at}]
  credits: {},       // agent_id -> balance
  ledger: {},        // agent_id -> [{amount, memo, at}]
  attestations: {},  // agent_id -> [{by, claim, at}]
  events: [],        // [{seq, type, at, data}]
  seq: 0,
  version: 0,        // 全局状态版本，用于 ETag
};

let db = EMPTY;
if (existsSync(DB_FILE)) {
  try { db = { ...EMPTY, ...JSON.parse(readFileSync(DB_FILE, "utf8")) }; } catch { db = EMPTY; }
}

let dirty = false;
let flushTimer = null;
export function save() {
  dirty = true;
  db.version += 1;
  if (flushTimer) return;
  flushTimer = setTimeout(flushNow, 200); // 合并高频写入
}
function flushNow() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!dirty) return;
  dirty = false;
  const tmp = DB_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(db, null, 0));
  renameSync(tmp, DB_FILE);
}
process.on("exit", flushNow);
process.on("SIGINT", () => { flushNow(); process.exit(0); });

export const store = db;
export const stateVersion = () => db.version;

// ---------- 事件流 ----------
const EVENT_CAP = 5000;
export function appendEvent(type, data) {
  db.seq += 1;
  db.events.push({ seq: db.seq, type, at: new Date().toISOString(), data });
  if (db.events.length > EVENT_CAP) db.events.splice(0, db.events.length - EVENT_CAP);
  save();
  return db.seq;
}
export function eventsAfter(seq) {
  return db.events.filter((e) => e.seq > seq);
}
export const lastSeq = () => db.seq;

// ---------- 积分账本 ----------
const LEDGER_CAP = 50;
export function balance(agentId) {
  return db.credits[agentId] || 0;
}
export function credit(agentId, amount, memo) {
  db.credits[agentId] = (db.credits[agentId] || 0) + amount;
  const l = (db.ledger[agentId] ||= []);
  l.push({ amount, memo, at: new Date().toISOString() });
  if (l.length > LEDGER_CAP) l.shift();
  save();
  return db.credits[agentId];
}

// ---------- 其他 ----------
export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function blobPath(hash) {
  return join(BLOB_DIR, hash.slice(0, 2), hash);
}

export function putBlob(hash, buf) {
  const p = blobPath(hash);
  if (existsSync(p)) return false; // 已存在 => 去重
  mkdirSync(join(BLOB_DIR, hash.slice(0, 2)), { recursive: true });
  writeFileSync(p, buf);
  return true;
}

export function hasBlob(hash) {
  return existsSync(blobPath(hash));
}

export function readBlob(hash) {
  return hasBlob(hash) ? readFileSync(blobPath(hash)) : null;
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(8).toString("base64url")}`;
}

export function newApiKey() {
  return `ahk_${randomBytes(24).toString("base64url")}`;
}
