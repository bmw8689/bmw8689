// 域子链：高频事件在自己的哈希链上跑，每 N 条封存一块，
// 状态根锚定到主链；跨域引用只信"主链锚点 + Merkle 包含证明"，不走消息桥。
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { canonicalize, sha256, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "./registry.js";

export interface SubEntry {
  id: string;
  type: string;
  data: Record<string, unknown>;
  at: string;
}

// PoA 多签签名者（原型：服务端代管验证者密钥；生产中验证者独立节点）
export interface PoASigner {
  did: string;
  privateKey: string;
}

export interface SubBlock {
  height: number;
  prevHash: string;
  entries: SubEntry[];
  entryRoot: string;
  stateRoot: string;
  blockHash: string;
  sealedAt: string;
  // PoA 多签：封块者集合中 ≥2/3 验证者对块哈希签名
  seals?: { by: string; signatureValue: string }[];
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
  poaFrom?: number; // 从该高度起要求 2/3 验证者多签
  deferSeal = false; // 多节点模式：满批不自动封，交由远程多签流程
  private filePath: string;
  private signers?: () => PoASigner[];

  constructor(public id: string, public anchorInterval: number, filePath: string, signers?: () => PoASigner[]) {
    this.filePath = filePath;
    this.signers = signers;
    if (existsSync(filePath)) {
      try {
        const s = JSON.parse(readFileSync(filePath, "utf8"));
        this.blocks = s.blocks;
        this.open = s.open;
        this.poaFrom = s.poaFrom;
      } catch {
        this.blocks = [];
        this.open = [];
      }
    }
  }

  private persist() {
    writeFileSync(this.filePath, JSON.stringify({ blocks: this.blocks, open: this.open, poaFrom: this.poaFrom }, null, 2));
  }

  append(type: string, data: Record<string, unknown>, registry: Registry): SubEntry {
    const e: SubEntry = { id: `${this.id}:${nonce()}${nonce()}`, type, data, at: new Date().toISOString() };
    this.open.push(e);
    if (!this.deferSeal && this.open.length >= this.anchorInterval) this.seal(registry);
    else this.persist();
    this.onLocalAppend?.(e);
    return e;
  }

  // 多节点：peer 同步来的开放条目（按 entry id 去重）
  onLocalAppend?: (e: SubEntry) => void;
  addRemote(e: SubEntry): boolean {
    if (this.blocks.some((b) => b.entries.some((x) => x.id === e.id))) return false;
    if (this.open.some((x) => x.id === e.id)) return false;
    this.open.push(e);
    this.persist();
    return true;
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
    const signers = this.signers?.() ?? [];
    if (signers.length) {
      if (this.poaFrom === undefined) this.poaFrom = block.height;
      block.seals = signers.map((s) => ({ by: s.did, signatureValue: signBytes(block.blockHash, s.privateKey) }));
    }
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

  // ---------- 多节点跨节点封块 ----------
  // 提议者：用本地开放条目构造候选块（不入库、无 seals）
  sealCandidate(): SubBlock | null {
    if (!this.open.length) return null;
    const prev = this.blocks[this.blocks.length - 1];
    const prevHash = prev ? prev.blockHash : "0".repeat(64);
    const { root } = merkle(this.open.map(entryHash));
    const stateRoot = sha256((prev?.stateRoot ?? "0".repeat(64)) + root);
    const sealedAt = new Date().toISOString();
    const height = this.blocks.length;
    return {
      height, prevHash, entries: this.open, entryRoot: root, stateRoot, sealedAt,
      blockHash: sha256(canonicalize({ height, prevHash, entryRoot: root, stateRoot, sealedAt })),
    };
  }

  // 链接与重算核验（高度/prevHash/三根）——签块与收块共用
  validateLinkage(b: SubBlock): string | null {
    if (b.height !== this.blocks.length) return `高度不符（本链 tip=${this.blocks.length}，候选=${b.height}）`;
    const prev = this.blocks[this.blocks.length - 1];
    const prevHash = prev ? prev.blockHash : "0".repeat(64);
    if (b.prevHash !== prevHash) return "prevHash 与本链尾不符";
    const { root } = merkle(b.entries.map(entryHash));
    const stateRoot = sha256((prev?.stateRoot ?? "0".repeat(64)) + root);
    const blockHash = sha256(canonicalize({ height: b.height, prevHash, entryRoot: root, stateRoot, sealedAt: b.sealedAt }));
    if (b.entryRoot !== root) return "entryRoot 重算不符（条目被篡改）";
    if (b.stateRoot !== stateRoot) return "stateRoot 重算不符";
    if (b.blockHash !== blockHash) return "blockHash 重算不符";
    return null;
  }

  // 验证者签候选块前：除重算外，还要求条目已同步到手（不盲签未见内容）
  validateCandidate(b: SubBlock): string | null {
    const bad = this.validateLinkage(b);
    if (bad) return bad;
    for (const e of b.entries) {
      const known = this.open.some((x) => x.id === e.id) || this.blocks.some((bl) => bl.entries.some((x) => x.id === e.id));
      if (!known) return `条目 ${e.id} 不在本节点（尚未同步）`;
    }
    return null;
  }

  // 提议者集齐法定人数多签后：入库 + 锚定主链
  finalize(candidate: SubBlock, seals: { by: string; signatureValue: string }[], registry: Registry): SubBlock {
    if (this.poaFrom === undefined) this.poaFrom = candidate.height;
    const block: SubBlock = { ...candidate, seals };
    this.blocks.push(block);
    this.open = [];
    this.anchor(block, registry);
    return block;
  }

  // 非提议者收到已封块：重算 + 验证节点多签法定人数，才接受进链
  // （成品块内容已由 2/3 验证者对块哈希的签名背书，无需条目曾在本节点出现）
  acceptRemoteBlock(block: SubBlock, nodeKeys: Map<string, string>): { ok: boolean; reason?: string } {
    const bad = this.validateLinkage(block);
    if (bad) return { ok: false, reason: bad };
    if (!block.seals || !block.seals.length) return { ok: false, reason: "块没有任何验证者签名" };
    const quorum = Math.ceil((nodeKeys.size * 2) / 3);
    const valid = block.seals.filter((sl) => {
      const pub = nodeKeys.get(sl.by);
      return !!pub && verifyBytes(block.blockHash, sl.signatureValue, pub);
    });
    if (valid.length < quorum) return { ok: false, reason: `PoA 节点多签不足 ${valid.length}/${quorum}` };
    if (this.poaFrom === undefined) this.poaFrom = block.height;
    this.blocks.push(block);
    // 本节点开放池中已被该块收录的条目去重（双提议竞争时收敛）
    const ids = new Set(block.entries.map((e) => e.id));
    this.open = this.open.filter((e) => !ids.has(e.id));
    this.persist();
    return { ok: true };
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

  // 完整核验：子链哈希链接 + 每块重算 + PoA 多签法定人数 + 锚点确实进了主链
  // nodeKeys：多节点模式下 节点DID->公钥（seals 由节点密钥签）；单节点走 validator DID 文档
  verify(
    registry: Registry,
    validatorDids: string[] = [],
    nodeKeys: Map<string, string> = new Map()
  ): { ok: boolean; blocks: number; anchored: number; brokenAt?: number; detail?: string } {
    let prevHash = "0".repeat(64);
    let prevState = "0".repeat(64);
    let anchored = 0;
    const quorum = Math.ceil((validatorDids.length * 2) / 3);
    for (const b of this.blocks) {
      const { root } = merkle(b.entries.map(entryHash));
      const stateRoot = sha256(prevState + root);
      const blockHash = sha256(canonicalize({ height: b.height, prevHash, entryRoot: root, stateRoot, sealedAt: b.sealedAt }));
      if (b.prevHash !== prevHash || b.entryRoot !== root || b.stateRoot !== stateRoot || b.blockHash !== blockHash) {
        return { ok: false, blocks: this.blocks.length, anchored, brokenAt: b.height, detail: "块内容/链接与重算不符" };
      }
      if (this.poaFrom !== undefined && b.height >= this.poaFrom) {
        const valid = (b.seals ?? []).filter((sl) => {
          if (!validatorDids.includes(sl.by)) return false;
          const pub = nodeKeys.get(sl.by);
          if (pub) return verifyBytes(b.blockHash, sl.signatureValue, pub);
          const doc = registry.resolve(sl.by);
          return !!doc && verifyBytes(b.blockHash, sl.signatureValue, doc.verificationMethod[0].publicKeyBase64);
        });
        if (valid.length < quorum)
          return { ok: false, blocks: this.blocks.length, anchored, brokenAt: b.height, detail: `PoA 多签不足 ${valid.length}/${quorum}` };
      }
      if (!registry.hasEntryText(b.blockHash)) {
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
    if (!registry.hasEntryText(proof.block.blockHash))
      return { valid: false, reason: "该块尚未锚定主链，引用不可信" };
    return { valid: true, reason: `已锚定主链 #${block.anchored?.mainHeight ?? "?"}` };
  }
}
