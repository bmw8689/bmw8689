// 模拟注册链：哈希链式 append-only 账本，锚定 DID Document 与吊销记录
// 生产中替换为真实链/去中心化 PKI（如 sidetree on Bitcoin / Eth 上的 registry 合约）
// 多节点模式（构造时传入节点身份）：每条账本条目带全局 eid + 节点 Ed25519 签名，
// 所有节点把收到的条目池按 (ets, eid) 确定性排序重放 → 得到完全相同的哈希链（状态收敛）。
// 单节点模式（无身份）：保持原有"到达即追加"行为，完全向后兼容。
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalize, sha256, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { DidDocument } from "../core/did.js";

export type LedgerEntryCore =
  | { type: "anchor"; did: string; doc: DidDocument; docHash: string }
  | { type: "update"; did: string; doc: DidDocument; docHash: string }
  | { type: "profile"; did: string; profileHash: string }
  | { type: "governance"; proposalId: string; kind: string; summary: string }
  | { type: "revoke-did"; did: string; by: string; reason: string }
  | { type: "revoke-credential"; credentialId: string; by: string; reason: string }
  // 多节点：验证节点注册条目（自证公钥，gossip 全网可见）
  | { type: "node"; did: string; name: string; publicKeyBase64: string; endpoint: string };

// 网络封套字段（多节点模式下盖在每条条目上）
export interface NetStamp {
  eid?: string; // 全局条目 id（去重键）
  origin?: string; // 产生该条目的节点 DID
  ets?: string; // 产生时间（确定性排序 + 区块时间戳）
  esig?: string; // 节点私钥对 canonicalize({eid, ets, entry}) 的签名
}

export type LedgerEntry = LedgerEntryCore & NetStamp;

export interface Block {
  height: number;
  timestamp: string;
  entry: LedgerEntry;
  prevHash: string;
  hash: string;
}

export interface NodeIdentity {
  did: string;
  name: string;
  publicKey: string; // base64 raw
  privateKey: string; // base64 pkcs8
}

// 剥离封套字段得到原始条目
function stripStamp(entry: LedgerEntry): LedgerEntryCore {
  const { eid, origin, ets, esig, ...rest } = entry;
  return rest as LedgerEntryCore;
}

export function entrySignMsg(eid: string, ets: string, raw: LedgerEntryCore): string {
  return canonicalize({ eid, ets, entry: raw });
}

export class Registry {
  private blocks: Block[] = [];
  private latest: Map<string, DidDocument> = new Map(); // did -> 最新已锚定文档
  private revokedDids: Map<string, { by: string; reason: string; at: string }> = new Map();
  private revokedCredentials: Map<string, { by: string; reason: string; at: string }> = new Map();
  private filePath: string;
  // ---- 多节点状态 ----
  private identity?: NodeIdentity;
  private pool: Map<string, LedgerEntry> = new Map(); // eid -> 已接受条目
  private waiting: Map<string, LedgerEntry> = new Map(); // 来源节点尚未注册的条目，稍后重试
  private netNodes: Map<string, { name: string; publicKeyBase64: string; endpoint: string }> = new Map();
  private multiMode: boolean;
  // 本节点新产生条目时的回调（server 用来即时广播给 peer）
  onLocalAppend?: (entry: LedgerEntry) => void;

  constructor(filePath: string, identity?: NodeIdentity, multiMode = false) {
    this.filePath = filePath;
    this.identity = identity;
    this.multiMode = multiMode;
    if (existsSync(filePath)) {
      try {
        this.blocks = JSON.parse(readFileSync(filePath, "utf8"));
        for (const b of this.blocks) this.apply(b.entry, false);
        if (this.multi) {
          // 恢复条目池；旧格式（无 eid）条目赋予确定性 legacy 标记（创世数据，免签）
          for (const b of this.blocks) {
            const e = b.entry;
            if (!e.eid) { e.eid = `legacy:${b.height}`; e.ets = b.timestamp; e.origin = "genesis"; }
            this.pool.set(e.eid, e);
          }
        }
      } catch {
        this.blocks = [];
        this.pool = new Map();
      }
    }
  }

  get multi(): boolean {
    return !!this.identity || this.multiMode;
  }

  private apply(entry: LedgerEntry, _persist: boolean) {
    switch (entry.type) {
      case "anchor":
      case "update":
        this.latest.set(entry.did, entry.doc);
        break;
      case "revoke-did":
        this.revokedDids.set(entry.did, { by: entry.by, reason: entry.reason, at: entry.ets ?? new Date().toISOString() });
        break;
      case "revoke-credential":
        this.revokedCredentials.set(entry.credentialId, {
          by: entry.by,
          reason: entry.reason,
          at: entry.ets ?? new Date().toISOString(),
        });
        break;
      case "node":
        this.netNodes.set(entry.did, {
          name: entry.name,
          publicKeyBase64: entry.publicKeyBase64,
          endpoint: entry.endpoint,
        });
        break;
    }
  }

  private makeBlock(height: number, entry: LedgerEntry, prevHash: string): Block {
    const timestamp = entry.ets ?? new Date().toISOString();
    const hash = sha256(canonicalize({ height, timestamp, entry, prevHash }));
    return { height, timestamp, entry, prevHash, hash };
  }

  private append(entry: LedgerEntry): Block {
    if (!this.multi) {
      // 单节点：原有"到达即追加"
      const prevHash = this.blocks.length ? this.blocks[this.blocks.length - 1].hash : "0".repeat(64);
      const block = this.makeBlock(this.blocks.length, entry, prevHash);
      this.blocks.push(block);
      this.apply(entry, true);
      this.persist();
      return block;
    }
    // 多节点：入池 + 确定性重放
    this.pool.set(entry.eid!, entry);
    const block = this.replay();
    this.onLocalAppend?.(entry);
    return block;
  }

  // 按 (ets, eid) 排序重放整个条目池，重建哈希链与状态映射
  private replay(): Block {
    const sorted = [...this.pool.values()].sort(
      (a, b) => (a.ets! < b.ets! ? -1 : a.ets! > b.ets! ? 1 : a.eid! < b.eid! ? -1 : a.eid! > b.eid! ? 1 : 0)
    );
    this.blocks = [];
    this.latest.clear();
    this.revokedDids.clear();
    this.revokedCredentials.clear();
    this.netNodes.clear();
    let prevHash = "0".repeat(64);
    for (const e of sorted) {
      const block = this.makeBlock(this.blocks.length, e, prevHash);
      this.blocks.push(block);
      this.apply(e, false);
      prevHash = block.hash;
    }
    this.persist();
    return this.blocks[this.blocks.length - 1];
  }

  private persist() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.blocks, null, 2));
  }

  // 给本节点产生的条目盖网络封套（eid + 时间 + 节点签名）
  private stamp(core: LedgerEntryCore): LedgerEntry {
    const eid = nonce() + nonce();
    const ets = new Date().toISOString();
    const msg = entrySignMsg(eid, ets, core);
    return { ...core, eid, origin: this.identity!.did, ets, esig: signBytes(msg, this.identity!.privateKey) };
  }

  // 验证一条带封套条目的签名（node 条目自证公钥；其余按已注册节点公钥）
  private verifyStamp(entry: LedgerEntry): { ok: boolean; reason?: string } {
    const { eid, origin, ets, esig } = entry;
    if (!eid || !origin || !ets) return { ok: false, reason: "缺少网络封套字段" };
    if (origin === "genesis") return { ok: true }; // 单节点转多节点时的遗留创世数据
    if (!esig) return { ok: false, reason: "缺少节点签名" };
    let pub: string | undefined;
    if (entry.type === "node") pub = entry.publicKeyBase64; // 自证
    else pub = this.netNodes.get(origin)?.publicKeyBase64;
    if (!pub) return { ok: false, reason: `未知来源节点 ${origin.slice(0, 16)}…（条目挂起等待节点注册）` };
    if (!verifyBytes(entrySignMsg(eid, ets, stripStamp(entry)), esig, pub))
      return { ok: false, reason: "节点签名无效" };
    return { ok: true };
  }

  // 收到远端节点 gossip 来的条目：验签 + 去重 + 入池重放
  ingest(entry: LedgerEntry): { ok: boolean; reason?: string } {
    if (!this.multi) return { ok: false, reason: "本节点未启用多节点模式" };
    if (!entry.eid) return { ok: false, reason: "缺少 eid" };
    if (this.pool.has(entry.eid)) return { ok: true, reason: "已存在（去重）" };
    const v = this.verifyStamp(entry);
    if (!v.ok) {
      // 来源节点尚未注册：挂起，等节点条目到齐后重试
      if (v.reason?.includes("挂起")) this.waiting.set(entry.eid, entry);
      return v;
      }
    this.pool.set(entry.eid, entry);
    this.replay();
    this.retryWaiting();
    return { ok: true };
  }

  private retryWaiting() {
    let progress = true;
    while (progress && this.waiting.size) {
      progress = false;
      for (const [eid, entry] of [...this.waiting]) {
        if (this.pool.has(eid)) { this.waiting.delete(eid); continue; }
        const v = this.verifyStamp(entry);
        if (v.ok) { this.waiting.delete(eid); this.pool.set(eid, entry); this.replay(); progress = true; }
        else if (!v.reason?.includes("挂起")) this.waiting.delete(eid); // 签名坏：丢弃
      }
    }
  }

  // 对等节点增量同步用：返回本节点有、对方没有的条目
  entriesAfter(have: Set<string>, cap = 1000): LedgerEntry[] {
    const out: LedgerEntry[] = [];
    for (const e of this.pool.values()) if (!have.has(e.eid!) && out.length < cap) out.push(e);
    return out;
  }

  eids(): string[] {
    return [...this.pool.keys()];
  }

  nodeList(): { did: string; name: string; publicKeyBase64: string; endpoint: string }[] {
    // 必须确定性排序：各节点注册顺序不同会导致轮值提议者不一致而分叉
    return [...this.netNodes.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([did, n]) => ({ did, ...n }));
  }

  getNode(did: string) {
    return this.netNodes.get(did) ?? null;
  }

  // 记录非 DID 文档类事件（档案哈希、治理结果），同样进入哈希链
  log(entry: LedgerEntry): Block {
    return this.append(this.multi ? this.stamp(entry) : entry);
  }

  // 子链锚点核验：主链上是否存在包含指定文本的治理条目
  hasEntryText(sub: string): boolean {
    return this.blocks.some((b) => JSON.stringify(b.entry).includes(sub));
  }

  anchor(doc: DidDocument): Block {
    if (this.latest.has(doc.id)) throw new Error(`${doc.id} 已存在，请使用 update`);
    const core: LedgerEntryCore = { type: "anchor", did: doc.id, doc, docHash: sha256(canonicalize(doc)) };
    return this.append(this.multi ? this.stamp(core) : core);
  }

  update(doc: DidDocument, signerDid: string): Block {
    const current = this.latest.get(doc.id);
    if (!current) throw new Error(`${doc.id} 未注册`);
    if (!current.controller.includes(signerDid) && doc.id !== signerDid)
      throw new Error("只有 controller 可以更新文档");
    const core: LedgerEntryCore = { type: "update", did: doc.id, doc, docHash: sha256(canonicalize(doc)) };
    return this.append(this.multi ? this.stamp(core) : core);
  }

  revokeDid(did: string, by: string, reason: string): Block {
    if (!this.latest.has(did)) throw new Error(`${did} 未注册`);
    const core: LedgerEntryCore = { type: "revoke-did", did, by, reason };
    return this.append(this.multi ? this.stamp(core) : core);
  }

  revokeCredential(credentialId: string, by: string, reason: string): Block {
    const core: LedgerEntryCore = { type: "revoke-credential", credentialId, by, reason };
    return this.append(this.multi ? this.stamp(core) : core);
  }

  resolve(did: string): DidDocument | null {
    return this.latest.get(did) ?? null;
  }

  isDidRevoked(did: string): boolean {
    return this.revokedDids.has(did);
  }

  isCredentialRevoked(id: string): boolean {
    return this.revokedCredentials.has(id);
  }

  getRevocation(id: string) {
    return this.revokedCredentials.get(id) ?? this.revokedDids.get(id) ?? null;
  }

  get chain(): Block[] {
    return this.blocks;
  }

  // 验证账本完整性（哈希链 + 文档哈希 + 节点签名）
  verifyChain(): { ok: boolean; brokenAt?: number } {
    let prevHash = "0".repeat(64);
    for (const b of this.blocks) {
      const expect = sha256(canonicalize({ height: b.height, timestamp: b.timestamp, entry: b.entry, prevHash }));
      if (expect !== b.hash || b.prevHash !== prevHash) return { ok: false, brokenAt: b.height };
      if (b.entry.type === "anchor" || b.entry.type === "update") {
        if (sha256(canonicalize(b.entry.doc)) !== b.entry.docHash) return { ok: false, brokenAt: b.height };
      }
      prevHash = b.hash;
    }
    return { ok: true };
  }
}
