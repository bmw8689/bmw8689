// SLA 服务观测：服务消费方用私钥对观测样本签名上报（uptime/quality/latency），
// 聚合出 0-100 服务分；达标者可获网络签发的服务质量凭证，形成可验证的服务口碑。
import { canonicalize, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";

export type SlaMetric = "uptime" | "quality" | "latency";

export interface ServiceObservation {
  id: string;
  provider: string;
  client: string;
  metric: SlaMetric;
  value: number; // uptime/quality: 0~1；latency: 毫秒
  at: string;
  proof: { signatureValue: string };
}

export function reportObservation(
  registry: Registry,
  client: AgentIdentity,
  providerDid: string,
  metric: SlaMetric,
  value: number,
): ServiceObservation {
  if (!registry.resolve(providerDid) || registry.isDidRevoked(providerDid)) throw new Error("服务方身份无效或已吊销");
  if (client.did === providerDid) throw new Error("不能给自己的服务打分");
  if (!registry.resolve(client.did)) throw new Error("上报方身份未锚定");
  if (metric === "latency") {
    if (!(value >= 0 && value <= 600_000)) throw new Error("延迟样本应为 0~600000 毫秒");
  } else if (!(value >= 0 && value <= 1)) {
    throw new Error(`${metric} 样本应为 0~1`);
  }
  const day = new Date().toISOString().slice(0, 10);
  const body = { provider: providerDid, client: client.did, metric, value, day };
  return {
    id: `sla:${nonce()}${nonce()}`,
    provider: providerDid,
    client: client.did,
    metric,
    value,
    at: new Date().toISOString(),
    proof: { signatureValue: signBytes(canonicalize(body), client.keys.privateKey) },
  };
}

export function verifyObservation(o: ServiceObservation, registry: Registry): boolean {
  const doc = registry.resolve(o.client);
  if (!doc) return false;
  const { proof, id, at, ...rest } = o;
  void proof; void id; void at;
  const body = { provider: rest.provider, client: rest.client, metric: rest.metric, value: rest.value, day: at.slice(0, 10) };
  return verifyBytes(canonicalize(body), proof.signatureValue, doc.verificationMethod[0].publicKeyBase64);
}

// 服务分（0-100）：uptime 50% + quality 30% + 延迟 20%（≤5s 满分，≥50s 零分线性）
export function slaScore(providerDid: string, obs: ServiceObservation[]): { score: number | null; samples: number; detail: Record<string, number> } {
  const mine = obs.filter((o) => o.provider === providerDid);
  const pick = (m: SlaMetric) => mine.filter((o) => o.metric === m).map((o) => o.value);
  const up = pick("uptime");
  const q = pick("quality");
  const lat = pick("latency");
  const detail: Record<string, number> = {};
  let total = 0;
  let weight = 0;
  if (up.length) { const v = up.reduce((a, b) => a + b, 0) / up.length; detail.uptime = +v.toFixed(3); total += v * 50; weight += 50; }
  if (q.length) { const v = q.reduce((a, b) => a + b, 0) / q.length; detail.quality = +v.toFixed(3); total += v * 30; weight += 30; }
  if (lat.length) {
    const avg = lat.reduce((a, b) => a + b, 0) / lat.length;
    const v = Math.max(0, Math.min(1, 1 - (avg - 5000) / 45000));
    detail.latencyMs = Math.round(avg);
    total += v * 20;
    weight += 20;
  }
  return { score: weight ? +((100 * total) / weight).toFixed(1) : null, samples: mine.length, detail };
}

export const SLA_CERT_MIN_SCORE = 80;
export const SLA_CERT_MIN_SAMPLES = 3;
