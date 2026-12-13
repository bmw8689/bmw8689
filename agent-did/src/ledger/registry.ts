// 模拟注册链：哈希链式 append-only 账本，锚定 DID Document 与吊销记录
// 生产中替换为真实链/去中心化 PKI（如 sidetree on Bitcoin / Eth 上的 registry 合约）
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalize, sha256 } from "../core/crypto.js";
import type { DidDocument } from "../core/did.js";

export type LedgerEntry =
  | { type: "anchor"; did: string; doc: DidDocument; docHash: string }
  | { type: "update"; did: string; doc: DidDocument; docHash: string }
  | { type: "profile"; did: string; profileHash: string }
  | { type: "governance"; proposalId: string; kind: string; summary: string }
  | { type: "revoke-did"; did: string; by: string; reason: string }
  | { type: "revoke-credential"; credentialId: string; by: string; reason: string };

export interface Block {
  height: number;
  timestamp: string;
  entry: LedgerEntry;
  prevHash: string;
  hash: string;
}

export class Registry {
  private blocks: Block[] = [];
  private latest: Map<string, DidDocument> = new Map(); // did -> 最新已锚定文档
  private revokedDids: Map<string, { by: string; reason: string; at: string }> = new Map();
  private revokedCredentials: Map<string, { by: string; reason: string; at: string }> = new Map();
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      try {
        this.blocks = JSON.parse(readFileSync(filePath, "utf8"));
        for (const b of this.blocks) this.apply(b.entry, false);
      } catch {
        this.blocks = [];
      }
    }
  }

  private apply(entry: LedgerEntry, _persist: boolean) {
    switch (entry.type) {
      case "anchor":
      case "update":
        this.latest.set(entry.did, entry.doc);
        break;
      case "revoke-did":
        this.revokedDids.set(entry.did, { by: entry.by, reason: entry.reason, at: new Date().toISOString() });
        break;
      case "revoke-credential":
        this.revokedCredentials.set(entry.credentialId, {
          by: entry.by,
          reason: entry.reason,
          at: new Date().toISOString(),
        });
        break;
    }
  }

  private append(entry: LedgerEntry): Block {
    const prevHash = this.blocks.length ? this.blocks[this.blocks.length - 1].hash : "0".repeat(64);
    const height = this.blocks.length;
    const timestamp = new Date().toISOString();
    const hash = sha256(canonicalize({ height, timestamp, entry, prevHash }));
    const block: Block = { height, timestamp, entry, prevHash, hash };
    this.blocks.push(block);
    this.apply(entry, true);
    this.persist();
    return block;
  }

  private persist() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.blocks, null, 2));
  }

  // 记录非 DID 文档类事件（档案哈希、治理结果），同样进入哈希链
  log(entry: LedgerEntry): Block {    return this.append(entry);
  }

  // 子链锚点核验：主链上是否存在包含指定文本的治理条目
  hasEntryText(sub: string): boolean {
    return this.blocks.some((b) => JSON.stringify(b.entry).includes(sub));
  }

  anchor(doc: DidDocument): Block {    if (this.latest.has(doc.id)) throw new Error(`${doc.id} 已存在，请使用 update`);
    return this.append({ type: "anchor", did: doc.id, doc, docHash: sha256(canonicalize(doc)) });
  }

  update(doc: DidDocument, signerDid: string): Block {
    const current = this.latest.get(doc.id);
    if (!current) throw new Error(`${doc.id} 未注册`);
    if (!current.controller.includes(signerDid) && doc.id !== signerDid)
      throw new Error("只有 controller 可以更新文档");
    return this.append({ type: "update", did: doc.id, doc, docHash: sha256(canonicalize(doc)) });
  }

  revokeDid(did: string, by: string, reason: string): Block {
    if (!this.latest.has(did)) throw new Error(`${did} 未注册`);
    return this.append({ type: "revoke-did", did, by, reason });
  }

  revokeCredential(credentialId: string, by: string, reason: string): Block {
    return this.append({ type: "revoke-credential", credentialId, by, reason });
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

  // 验证账本完整性（哈希链 + 文档哈希）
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
