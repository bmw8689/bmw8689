// did:key 互认桥：解析 W3C did:key（Ed25519, multibase 'z' + base58btc + multicodec 0xed01），
// 让外部生态（如 did:key 签名的凭证/消息）无需迁移即可被本网络验证，实现跨身份体系互认。
import { verifyBytes } from "./crypto.js";
import { Buffer } from "node:buffer";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function decodeBase58(str: string): Uint8Array {
  let num = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error(`非法 base58 字符: ${ch}`);
    num = num * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  // 前导 '1' 表示前导零字节
  for (const ch of str) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return new Uint8Array(bytes);
}

// 返回 raw Ed25519 公钥的 base64；非 Ed25519 did:key 返回 null
export function parseEd25519DidKey(did: string): string | null {
  if (!did.startsWith("did:key:z")) return null;
  try {
    const bytes = decodeBase58(did.slice("did:key:z".length));
    if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 0x01) return null;
    return Buffer.from(bytes.subarray(2)).toString("base64");
  } catch {
    return null;
  }
}

export function encodeEd25519DidKey(publicKeyB64: string): string {
  const raw = Buffer.from(publicKeyB64, "base64");
  const withPrefix = Buffer.concat([Buffer.from([0xed, 0x01]), raw]);
  // base58 编码
  let num = 0n;
  for (const b of withPrefix) num = (num << 8n) | BigInt(b);
  let out = "";
  while (num > 0n) {
    out = B58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of withPrefix) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return `did:key:z${out}`;
}

export function verifyDidKey(did: string, message: string, signatureB64: string): boolean {
  const pk = parseEd25519DidKey(did);
  return pk ? verifyBytes(message, signatureB64, pk) : false;
}
