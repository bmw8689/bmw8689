// 预言机网络：质押入会的委员会对价格源（汇率/电价/算力价）独立报价，
// 取中位数发布。单个恶意预言机无法操纵结果（离群值被中位数天然过滤）。
import { canonicalize, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";

export interface OracleReport {
  feedId: string;
  round: number;
  oracle: string;
  price: number;
  at: string;
  proof: { signatureValue: string };
}

export interface PriceFeed {
  id: string;
  label: string;
  unit: string;
  round: number;
  current: { price: number; at: string; n: number; oracles: string[] } | null;
}

export interface OracleState {
  committee: string[];
  feeds: PriceFeed[];
  reports: OracleReport[];
}

export const ORACLE_MIN_STAKE = 500;
export const ORACLE_MIN_CREDIT = 50;
export const ORACLE_COMMITTEE_MAX = 9;
export const ORACLE_MIN_REPORTS = 3;

export function defaultFeeds(): PriceFeed[] {
  return [
    { id: "fiat-usd-acu", label: "USD/ACU 汇率", unit: "ACU per USD", round: 0, current: null },
    { id: "power-kwh", label: "电价（数据中心）", unit: "ACU per kWh", round: 0, current: null },
    { id: "compute-gpu-hour", label: "算力价（GPU·时）", unit: "ACU per GPU·h", round: 0, current: null },
  ];
}

export function joinOracle(s: OracleState, did: string, staked: number, credit: number): void {
  if (s.committee.includes(did)) throw new Error("已在预言机委员会");
  if (s.committee.length >= ORACLE_COMMITTEE_MAX) throw new Error(`委员会已满（上限 ${ORACLE_COMMITTEE_MAX}）`);
  if (staked < ORACLE_MIN_STAKE) throw new Error(`预言机需质押 ≥${ORACLE_MIN_STAKE} ACU，当前 ${staked}`);
  if (credit < ORACLE_MIN_CREDIT) throw new Error(`预言机需信用 ≥${ORACLE_MIN_CREDIT}，当前 ${credit}`);
  s.committee.push(did);
}

export function reportPrice(
  s: OracleState,
  registry: Registry,
  oracle: AgentIdentity,
  feedId: string,
  price: number,
): OracleReport {
  if (!s.committee.includes(oracle.did)) throw new Error("非委员会成员无权报价（先质押入会）");
  const feed = s.feeds.find((f) => f.id === feedId);
  if (!feed) throw new Error("价格源不存在");
  if (!(price > 0)) throw new Error("报价必须为正数");
  if (registry.isDidRevoked(oracle.did)) throw new Error("DID 已吊销");
  if (s.reports.some((r) => r.feedId === feedId && r.round === feed.round && r.oracle === oracle.did))
    throw new Error("本轮已报过价");
  const body = { feedId, round: feed.round, oracle: oracle.did, price, at: new Date().toISOString() };
  const r: OracleReport = { ...body, proof: { signatureValue: signBytes(canonicalize(body), oracle.keys.privateKey) } };
  s.reports.push(r);
  return r;
}

// 中位数聚合：只计入有效签名 + 委员会在册成员的报价
export function publish(s: OracleState, registry: Registry, feedId: string): PriceFeed {
  const feed = s.feeds.find((f) => f.id === feedId);
  if (!feed) throw new Error("价格源不存在");
  const valid = s.reports.filter((r) => {
    if (r.feedId !== feedId || r.round !== feed.round) return false;
    if (!s.committee.includes(r.oracle)) return false;
    const doc = registry.resolve(r.oracle);
    if (!doc || registry.isDidRevoked(r.oracle)) return false;
    const { proof, ...body } = r;
    void proof;
    return verifyBytes(canonicalize(body), proof.signatureValue, doc.verificationMethod[0].publicKeyBase64);
  });
  if (valid.length < ORACLE_MIN_REPORTS)
    throw new Error(`有效报价 ${valid.length} < ${ORACLE_MIN_REPORTS}，本轮不发布`);
  const sorted = valid.map((r) => r.price).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const price = sorted.length % 2 ? sorted[mid] : +((sorted[mid - 1] + sorted[mid]) / 2).toFixed(6);
  feed.current = { price, at: new Date().toISOString(), n: valid.length, oracles: valid.map((r) => r.oracle) };
  feed.round++;
  return feed;
}

export function feedPrice(s: OracleState, feedId: string): number | null {
  return s.feeds.find((f) => f.id === feedId)?.current?.price ?? null;
}
