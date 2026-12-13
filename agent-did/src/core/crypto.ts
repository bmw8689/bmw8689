// Ed25519 原语：Node 内置 crypto，零外部依赖
import { generateKeyPairSync, sign, verify, createHash, randomBytes } from "node:crypto";

export interface KeyPair {
  publicKey: string; // base64 raw (32B)
  privateKey: string; // base64 pkcs8 der
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    // SPKI 的 ed25519 公钥末尾 32 字节是 raw key
    publicKey: publicKey.subarray(-32).toString("base64"),
    privateKey: privateKey.toString("base64"),
  };
}

export function signBytes(msg: Buffer | string, privateKeyB64: string): string {
  const key = createPrivateKeyFromDer(Buffer.from(privateKeyB64, "base64"));
  return sign(null, Buffer.from(msg), key).toString("base64");
}

export function verifyBytes(msg: Buffer | string, sigB64: string, publicKeyB64: string): boolean {
  try {
    const key = createPublicKeyFromRaw(Buffer.from(publicKeyB64, "base64"));
    return verify(null, Buffer.from(msg), key, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

function createPrivateKeyFromDer(der: Buffer) {
  // 手工包装成 PEM，避免依赖 keyObject 序列化细节
  const b64 = der.toString("base64").match(/.{1,64}/g)!.join("\n");
  return { key: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`, format: "pem" as const };
}

function createPublicKeyFromRaw(raw: Buffer) {
  // Ed25519 SPKI 前缀 (DER: 302a300506032b6570032100...)
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  const der = Buffer.concat([prefix, raw]);
  const b64 = der.toString("base64").match(/.{1,64}/g)!.join("\n");
  return { key: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`, format: "pem" as const };
}

// 签名/验签封装（对象 -> 规范化字符串）
export function canonicalize(obj: unknown): string {
  return JSON.stringify(obj, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v
  );
}

export function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function nonce(): string {
  return randomBytes(16).toString("hex");
}

export { sign as _sign, verify as _verify };
