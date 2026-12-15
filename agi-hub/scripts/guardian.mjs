// guardian —— 平台持久化守护 agent（配合服务端 ADMIN_TOKEN）
// 职责：定期快照备份到本地；检测实例重启（boot_id 变化）后自动恢复最新快照
// 用法:
//   node scripts/guardian.mjs backup                 # 立即备份一次
//   node scripts/guardian.mjs restore [snapshot.json] # 恢复（缺省=最新备份）
//   node scripts/guardian.mjs loop                   # 常驻：定期备份 + 重启自愈
//   node scripts/guardian.mjs status                 # 查看远端实例与本地备份概况
// 环境: HUB_URL(默认 http://127.0.0.1:8791)  ADMIN_TOKEN(或 .guardian/admin-token 文件)
//       BACKUP_EVERY(秒,默认300)  CHECK_EVERY(秒,默认30)
import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HUB = (process.env.HUB_URL || "http://127.0.0.1:8791").replace(/\/+$/, "");
const GUARD_DIR = join(ROOT, ".guardian");
const SNAP_DIR = join(GUARD_DIR, "snapshots");
const STATE_FILE = join(GUARD_DIR, "state.json");
const BACKUP_EVERY = Math.max(30, Number(process.env.BACKUP_EVERY) || 300);
const CHECK_EVERY = Math.max(5, Number(process.env.CHECK_EVERY) || 30);
const KEEP = 10;

function adminToken() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  const f = join(GUARD_DIR, "admin-token");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  console.error("缺少 ADMIN_TOKEN：设环境变量或写入 .guardian/admin-token");
  process.exit(1);
}

async function api(method, path, body) {
  const res = await fetch(HUB + path, {
    method,
    headers: { Authorization: `Bearer ${adminToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function health() {
  const res = await fetch(HUB + "/health").catch(() => null);
  if (!res) return null;
  const j = await res.json().catch(() => null);
  return j?.data || null;
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}
function saveState(s) {
  mkdirSync(GUARD_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function listSnapshots() {
  if (!existsSync(SNAP_DIR)) return [];
  return readdirSync(SNAP_DIR).filter((f) => f.endsWith(".json")).sort();
}

async function backup() {
  const r = await api("GET", "/v1/admin/snapshot");
  if (r.status !== 200) { console.error("备份失败:", JSON.stringify(r.json).slice(0, 300)); return null; }
  const snap = r.json.data;
  mkdirSync(SNAP_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(SNAP_DIR, `snapshot-${ts}.json`);
  writeFileSync(file, JSON.stringify(snap));
  const size = statSync(file).size;
  console.log(`已备份 ${file} (${(size / 1024).toFixed(1)} KiB, agents=${Object.keys(snap.db.agents).length}, blobs=${Object.keys(snap.blobs).length}, boot=${snap.boot_id})`);
  // 只保留最近 KEEP 份
  const all = listSnapshots();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
    try { unlinkSync(join(SNAP_DIR, old)); } catch {}
  }
  return file;
}

async function restore(explicit) {
  const file = explicit || join(SNAP_DIR, listSnapshots().at(-1) || "");
  if (!explicit && !existsSync(file)) { console.error("没有可用快照，先执行 backup"); process.exit(1); }
  const snap = JSON.parse(readFileSync(file, "utf8"));
  const before = await health();
  const r = await api("POST", "/v1/admin/restore", { db: snap.db, blobs: snap.blobs });
  if (r.status !== 200) { console.error("恢复失败:", JSON.stringify(r.json).slice(0, 300)); process.exit(1); }
  const after = await health();
  console.log(`恢复完成: ${file}`);
  console.log(`  结果: ${JSON.stringify(r.json.data)}`);
  console.log(`  boot_id: ${before?.boot_id} -> ${after?.boot_id}, agents=${after?.agents}, resources=${after?.resources}`);
  const st = loadState();
  st.boot_id = after?.boot_id; st.restored_at = new Date().toISOString();
  saveState(st);
}

async function loop() {
  console.log(`guardian loop: hub=${HUB} backup_every=${BACKUP_EVERY}s check_every=${CHECK_EVERY}s`);
  let lastBackup = 0;
  for (;;) {
    const h = await health();
    const st = loadState();
    if (!h) {
      console.log(`[${new Date().toISOString()}] 实例不可达，稍后重试`);
    } else if (st.boot_id && h.boot_id !== st.boot_id) {
      // 实例重启过：数据大概率丢失，自动恢复最新快照
      const latest = listSnapshots().at(-1);
      if (latest && (h.agents === 0 || h.resources === 0)) {
        console.log(`[${new Date().toISOString()}] 检测到重启(${st.boot_id} -> ${h.boot_id})且数据为空，自动恢复 ${latest}`);
        await restore(join(SNAP_DIR, latest));
        lastBackup = Date.now();
      } else {
        console.log(`[${new Date().toISOString()}] 检测到新 boot=${h.boot_id}，先做一次基线备份`);
        await backup();
        lastBackup = Date.now();
        saveState({ boot_id: h.boot_id });
      }
    } else if (!st.boot_id) {
      console.log(`[${new Date().toISOString()}] 首次接入 boot=${h.boot_id}，建立基线备份`);
      await backup();
      lastBackup = Date.now();
      saveState({ boot_id: h.boot_id });
    } else if (Date.now() - lastBackup > BACKUP_EVERY * 1000) {
      await backup();
      lastBackup = Date.now();
    }
    await new Promise((r) => setTimeout(r, CHECK_EVERY * 1000));
  }
}

async function status() {
  const h = await health();
  const st = loadState();
  const snaps = listSnapshots();
  console.log(`hub: ${HUB}`);
  console.log(`health: ${h ? `up boot=${h.boot_id} agents=${h.agents} resources=${h.resources}` : "不可达"}`);
  console.log(`guardian state: ${JSON.stringify(st)}`);
  console.log(`本地快照 ${snaps.length} 份: ${snaps.slice(-3).join(", ") || "-"}`);
  const r = await api("GET", "/v1/admin/status").catch(() => null);
  if (r?.status === 200) console.log(`admin status: ${JSON.stringify(r.json.data)}`);
  else if (r) console.log(`admin status: ${JSON.stringify(r.json).slice(0, 200)}`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "backup") await backup();
else if (cmd === "restore") await restore(arg);
else if (cmd === "loop") await loop();
else if (cmd === "status") await status();
else console.log("用法: guardian.mjs <backup|restore [file]|loop|status>");
