// 属性级 Merkle 承诺：签发方只对"claims 叶子哈希树根"签名，
// 持有者可只披露部分键值 + 包含证明，验证方无需看到其余属性
import { canonicalize, sha256 } from "../core/crypto.js";

export interface ProofStep {
  sibling: string;
  dir: "L" | "R"; // 兄弟节点在左还是在右
}

export function leafHash(key: string, value: unknown): string {
  return sha256(`${key}=${canonicalize(value)}`);
}

const H = (a: string, b: string) => sha256(a + b);

export function merkleRoot(leaves: string[]): string {
  if (leaves.length === 0) return sha256("");
  let level = [...leaves];
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i];
      const b = i + 1 < level.length ? level[i + 1] : level[i]; // 奇数复制末位
      next.push(H(a, b));
    }
    level = next;
  }
  return level[0];
}

export function merkleProof(leaves: string[], index: number): ProofStep[] {
  const path: ProofStep[] = [];
  let level = [...leaves];
  let idx = index;
  while (level.length > 1) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1 < level.length ? idx + 1 : idx; // 奇数层末位配对自己
    path.push({ sibling: level[siblingIdx], dir: isRight ? "L" : "R" });
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i];
      const b = i + 1 < level.length ? level[i + 1] : level[i];
      next.push(H(a, b));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return path;
}

export function verifyMerkleProof(root: string, leaf: string, path: ProofStep[]): boolean {
  let cur = leaf;
  for (const step of path) {
    cur = step.dir === "L" ? H(step.sibling, cur) : H(cur, step.sibling);
  }
  return cur === root;
}

// 从 claims 对象构建（键排序保证确定性）
export function buildClaimsTree(claims: Record<string, unknown>) {
  const keys = Object.keys(claims).sort();
  const leaves = keys.map((k) => leafHash(k, claims[k]));
  return { keys, leaves, root: merkleRoot(leaves) };
}
