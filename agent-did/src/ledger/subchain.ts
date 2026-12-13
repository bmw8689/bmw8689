// 域子链：高频事件在自己的哈希链上跑，每 N 条封存一块，
// 状态根锚定到主链；跨域引用只信"主链锚点 + Merkle 包含证明"，不走消息桥。
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { canonicalize, sha256, nonce } from "../core/crypto.js";
import type { Registry } from "./registry.js";

export interface SubEntry {
  id: string;
  type: string;
  data: Record<string, unknown>;
  at: string;
}

export interface SubBlock {
  height: number;
  prevHash: string;
  entries: SubEntry[];
  entryRoot: string;
  stateRoot: string;
  blockHash: string;
  sealedAt: string;
  anchored?: { summary: string; mainHeight: number };
}

export interface InclusionProof {
  chainId: string;
  entry: SubEntry;
  entryIndex: number;
  siblings: { hash: string; side: "L" | "R" }[];
  entryRoot: string;
  block: { height: number; prevHash: string; stateRoot: string; blockHash: string; sealedAt: string };
}

const entryHash = (e: SubEntry) => sha256(canonicalize(e));

function merkle(hashes: string[]): { root: string; paths: { hash: string; side: "L" | "R" }[][] } {
  const paths: { hash: string; side: "L" | "R" }[][] = hashes.map(() => []);
  let level = hashes.map((h, i) => ({ h, members: [i] }));
  while (level.length > 1) {
    const next: { h: string; members: number[] }[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1];
      if (right) {
        for (const m of left.members) paths[m].push({ hash: right.h, side: "R" });
        for (const m of right.members) paths[m].push({ hash: left.h, side: "L" });
        next.push({ h: sha256(left.h + right.h), members: [...left.members, ...right.members] });
      } else {
        for (const m of left.members) paths[m].push({ hash: left.h, side: "R" });
        next.push({ h: sha256(left.h + left.h), members: left.members });
      }
    }
    level = next;
  }
  return { root: level.length ? level[0].h : sha256("empty"), paths };
}

export function verifyInclusion(proof: InclusionProof): boolean {
  let h = entryHash(proof.entry);
  for (const s of proof.siblings) h = s.side === "R" ? sha256(h + s.hash) : sha256(s.hash + h);
  if (h !== proof.entryRoot) return false;
  const rebuilt = sha256(canonicalize({
    height: proof.block.height,
    prevHash: proof.block.prevHash,
    entryRoot: proof.entryRoot,
    stateRoot: proof.block.stateRoot,
    sealedAt: proof.block.sealedAt,
  }));
  return rebuilt === proof.block.blockHash;
}

export class SubChain {
  blocks: SubBlock[] = [];
  open: SubEntry[] = [];
  private filePath: string;

  constructor(public id: string, public anchorInterval: number, filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      try {
        const s = JSON.parse(readFileSync(filePath, "utf8"));
        this.blocks = s.blocks;
        this.open = s.open;
      } catch {
        this.blocks = [];
        this.open = [];
      }
    }
  }

  private persist() {
    writeFileSync(this.filePath, JSON.stringify({ blocks: this.blocks, open: this.open }, null, 2));
  }

  append(type: string, data: Record<string, unknown>, registry: Registry): SubEntry {
    const e: SubEntry = { id: `${this.id}:${nonce()}${nonce()}`, type, data, at: new Date().toISOString() };
    this.open.push(e);
    if (this.open.length >= this.anchorInterval) this.seal(registry);
    else this.persist();
    return e;
  }

  flush(registry: Registry): SubBlock | null {
    if (!this.open.length) return null;
    return this.seal(registry);
  }

  private seal(registry?: Registry): SubBlock {
    const prev = this.blocks[this.blocks.length - 1];
    const prevHash = prev ? prev.blockHash : "0".repeat(64);
    const { root } = merkle(this.open.map(entryHash));
    const stateRoot = sha256((prev?.stateRoot ?? "0".repeat(64)) + root);
    const sealedAt = new Date().toISOString();
    const block: SubBlock = {
      height: this.blocks.length,
      prevHash,
      entries: this.open,
      entryRoot: root,
      stateRoot,
      blockHash: "",
      sealedAt,
    };
    block.blockHash = sha256(canonicalize({
      height: block.height, prevHash: block.prevHash, entryRoot: block.entryRoot, stateRoot: block.stateRoot, sealedAt,
    }));
    this.blocks.push(block);
    this.open = [];
    if (registry) this.anchor(block, registry);
    this.persist();
    return block;
  }

  // 把块头（含状态根）锚定到主链
  anchor(block: SubBlock, registry: Registry) {
    const summary = `子链锚点 ${this.id}#${block.height} stateRoot=${block.stateRoot.slice(0, 16)} blockHash=${block.blockHash}`;
    const b = registry.log({ type: "governance", proposalId: `anchor:${this.id}:${block.height}`, kind: "subchain-anchor", summary });
    block.anchored = { summary, mainHeight: b.height };
    this.persist();
  }

  proof(entryId: string): InclusionProof | null {
    for (const b of this.blocks) {
      const idx = b.entries.findIndex((e) => e.id === entryId);
      if (idx >= 0) {
        const { paths } = merkle(b.entries.map(entryHash));
        return {
          chainId: this.id,
          entry: b.entries[idx],
          entryIndex: idx,
          siblings: paths[idx],
          entryRoot: b.entryRoot,
          block: { height: b.height, prevHash: b.prevHash, stateRoot: b.stateRoot, blockHash: b.blockHash, sealedAt: b.sealedAt },
        };
      }
    }
    return null;
  }

  // 完整核验：子链哈希链接 + 每块重算 + 锚点确实进了主链
  verify(registry: Registry): { ok: boolean; blocks: number; anchored: number; brokenAt?: number; detail?: string } {
    let prevHash = "0".repeat(64);
    let prevState = "0".repeat(64);
    let anchored = 0;
    for (const b of this.blocks) {
      const { root } = merkle(b.entries.map(entryHash));
      const stateRoot = sha256(prevState + root);
      const blockHash = sha256(canonicalize({ height: b.height, prevHash, entryRoot: root, stateRoot, sealedAt: b.sealedAt }));
      if (b.prevHash !== prevHash || b.entryRoot !== root || b.stateRoot !== stateRoot || b.blockHash !== blockHash) {
        return { ok: false, blocks: this.blocks.length, anchored, brokenAt: b.height, detail: "块内容/链接与重算不符" };
      }
      if (!b.anchored || !registry.hasEntryText(b.blockHash)) {
        return { ok: false, blocks: this.blocks.length, anchored, brokenAt: b.height, detail: "锚点未在主链上找到" };
      }
      anchored++;
      prevHash = blockHash;
      prevState = stateRoot;
    }
    return { ok: true, blocks: this.blocks.length, anchored };
  }

  // 跨域引用核验：外部域凭"包含证明 + 主链锚点"引用本链一笔事件
  verifyRef(proof: InclusionProof, registry: Registry): { valid: boolean; reason: string } {
    if (!verifyInclusion(proof)) return { valid: false, reason: "Merkle 包含证明无效" };
    const block = this.blocks.find((b) => b.blockHash === proof.block.blockHash);
    if (!block) return { valid: false, reason: "块不在子链上" };
    if (!block.anchored || !registry.hasEntryText(proof.block.blockHash))
      return { valid: false, reason: "该块尚未锚定主链，引用不可信" };
    return { valid: true, reason: `已锚定主链 #${block.anchored.mainHeight}` };
  }
}
