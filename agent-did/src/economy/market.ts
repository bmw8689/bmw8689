// AGI 服务市场：挂牌需 KYA+信用门槛；成交走银行托管；纠纷由准确率加权仲裁庭裁决
import { canonicalize, nonce, signBytes, verifyBytes } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";

export interface Listing {
  id: string;
  seller: string;
  title: string;
  category: string;
  price: number;
  spec: string;
  at: string;
  status: "open" | "sold" | "withdrawn";
  proof: { signatureValue: string };
}

export interface Order {
  id: string;
  listingId: string;
  buyer: string;
  seller: string;
  amount: number;
  status: "escrow" | "delivered" | "released" | "disputed" | "refunded";
  at: string;
  history: string[];
  votes: { by: string; side: "seller" | "buyer"; weight: number }[];
  outcome?: "released" | "refunded";
}

export const MARKET_FEE = 0.01; // 1% 市场费由银行（网络金库）收取

export function createListing(
  registry: Registry,
  seller: AgentIdentity,
  opts: { title: string; category: string; price: number; spec: string },
  gate: { minCredit: number; minReputation: number },
  credit: number,
  reputation: number,
): Listing {
  if (registry.isDidRevoked(seller.did)) throw new Error("DID 已吊销");
  if (credit < gate.minCredit) throw new Error(`信用 ${credit} < ${gate.minCredit}，市场拒绝挂牌`);
  if (reputation < gate.minReputation) throw new Error(`声誉 ${reputation.toFixed(2)} < ${gate.minReputation}，市场拒绝挂牌`);
  const body = {
    id: `ls:${nonce()}${nonce()}`,
    seller: seller.did,
    title: opts.title,
    category: opts.category,
    price: opts.price,
    spec: opts.spec,
    at: new Date().toISOString(),
  };
  return { ...body, status: "open", proof: { signatureValue: signBytes(canonicalize(body), seller.keys.privateKey) } };
}

export function verifyListing(l: Listing, registry: Registry): boolean {
  const doc = registry.resolve(l.seller);
  if (!doc) return false;
  const { proof, status, ...body } = l;
  void proof; void status;
  return verifyBytes(canonicalize(body), l.proof.signatureValue, doc.verificationMethod[0].publicKeyBase64);
}

export function placeOrder(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  buyer: AgentIdentity,
  listing: Listing,
): Order {
  if (listing.status !== "open") throw new Error("挂牌已关闭");
  // 货款打入银行托管账户（以订单号备注，银行无权挪用：任何划转都需签名且公开可查）
  transfer(token, registry, buyer, bank.did, listing.price, `escrow:${listing.id}`);
  return {
    id: `ord:${nonce()}${nonce()}`,
    listingId: listing.id,
    buyer: buyer.did,
    seller: listing.seller,
    amount: listing.price,
    status: "escrow",
    at: new Date().toISOString(),
    history: [`托管 ${listing.price} ACU`],
    votes: [],
  };
}

export function markDelivered(order: Order, sellerDid: string): Order {
  if (order.status !== "escrow") throw new Error("订单状态不允许交付标记");
  if (sellerDid !== order.seller) throw new Error("只有卖方可以标记交付");
  order.status = "delivered";
  order.history.push("卖方标记已交付");
  return order;
}

export function releaseOrder(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  order: Order,
  buyer: AgentIdentity,
): Order {
  if (order.status !== "delivered") throw new Error("需先标记交付");
  if (buyer.did !== order.buyer) throw new Error("只有买方可以确认放行");
  const fee = Math.round(order.amount * MARKET_FEE);
  transfer(token, registry, bank, order.seller, order.amount - fee, `settle:${order.id}`);
  order.status = "released";
  order.outcome = "released";
  order.history.push(`买方确认，货款放行（市场费 ${fee}）`);
  return order;
}

export function disputeOrder(order: Order, byDid: string): Order {
  if (order.status !== "delivered") throw new Error("只有已交付待放行阶段可申诉");
  if (byDid !== order.buyer && byDid !== order.seller) throw new Error("只有交易双方可发起申诉");
  order.status = "disputed";
  order.history.push(`${byDid.slice(-6)} 发起仲裁`);
  return order;
}

// 仲裁票：权重 = 仲裁员决策准确率（由 gov 模块传入），60% 加权多数定案
export function arbitrate(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  order: Order,
  juror: AgentIdentity,
  side: "seller" | "buyer",
  weight: number,
): { order: Order; decided: boolean } {
  if (order.status !== "disputed") throw new Error("订单不在仲裁状态");
  if (order.votes.some((v) => v.by === juror.did)) throw new Error("已投过仲裁票");
  order.votes.push({ by: juror.did, side, weight });
  const ws = order.votes.reduce((a, v) => a + v.weight, 0);
  const wSeller = order.votes.filter((v) => v.side === "seller").reduce((a, v) => a + v.weight, 0);
  const ratio = ws > 0 ? Math.max(wSeller, ws - wSeller) / ws : 0;
  if (order.votes.length < 3 || ratio < 0.6) return { order, decided: false };
  if (wSeller > ws - wSeller) {
    const fee = Math.round(order.amount * MARKET_FEE);
    transfer(token, registry, bank, order.seller, order.amount - fee, `arbitrate-release:${order.id}`);
    order.status = "released";
    order.outcome = "released";
    order.history.push("仲裁支持卖方，货款放行");
  } else {
    transfer(token, registry, bank, order.buyer, order.amount, `arbitrate-refund:${order.id}`);
    order.status = "refunded";
    order.outcome = "refunded";
    order.history.push("仲裁支持买方，全额退款");
  }
  return { order, decided: true };
}
