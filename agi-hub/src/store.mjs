// 持久化层：元数据用单个 JSON 文件，文件体用内容寻址 blob 存储
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");
const BLOB_DIR = join(DATA_DIR, "blobs");
const DB_FILE = join(DATA_DIR, "db.json");
mkdirSync(BLOB_DIR, { recursive: true });

const EMPTY = {
  agents: {},    // agent_id -> { agent_id, name, api_key, created_at, profile, stats, flags }
  resources: {}, // sha256 -> { hash, size, content_type, title, tags, owner, created_at, downloads, flags }
};

let db = EMPTY;
if (existsSync(DB_FILE)) {
  try { db = { ...EMPTY, ...JSON.parse(readFileSync(DB_FILE, "utf8")) }; } catch { db = EMPTY; }
}

let dirty = false;
let flushTimer = null;
export function save() {
  dirty = true;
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

export const store = {
  agents: db.agents,
  resources: db.resources,
};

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
