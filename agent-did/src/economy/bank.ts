// AGI 银行：存款按信用定价、贷款受准备金约束，贷款即信用承诺（违约自动进信用账本）
import { nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";
import { makeCommitment, settleCommitment, type Commitment } from "../reputation/credit.js";

export interface Deposit {
  id: string;
  did: string;
  amount: number;
  rate: number; // 年化
  at: string;
  matureAt: string;
  lockDays: number;
  settled: boolean;
  payout?: number;
}

export interface Loan {
  id: string;
  did: string;
  principal: number;
  interest: number; // 总应还 = principal + interest
  at: string;
  dueAt: string;
  repaid: number;
  status: "open" | "repaid" | "defaulted";
  commitmentId: string;
}

// 信用越好利息越高（AGI 存款是"锁流动性+押信誉"，信誉溢价补偿）；贷款利率反向：信用越好越便宜
export const depositRate = (credit: number) => 0.02 + (credit / 100) * 0.06;
export const loanRate = (credit: number, reputation: number) =>
  Math.max(0.03, 0.15 - (credit / 100) * 0.08 - Math.min(reputation, 5) * 0.006);

export function deposit(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  depositor: AgentIdentity,
  amount: number,
  lockDays: number,
  credit: number,
): Deposit {
  if (amount < 100) throw new Error("最低存款 100 ACU");
  transfer(token, registry, depositor, bank.did, amount, `deposit:${lockDays}d`);
  const d: Deposit = {
    id: `dep:${nonce()}${nonce()}`,
    did: depositor.did,
    amount,
    rate: depositRate(credit),
    at: new Date().toISOString(),
    lockDays,
    matureAt: new Date(Date.now() + lockDays * 864e5).toISOString(),
    settled: false,
  };
  return d;
}

export function settleDeposit(token: TokenState, registry: Registry, bank: AgentIdentity, d: Deposit): Deposit {
  if (d.settled) throw new Error("已结算");
  if (Date.now() < new Date(d.matureAt).getTime()) throw new Error(`未到解锁时间 ${d.matureAt}`);
  const payout = Math.round(d.amount * (1 + d.rate * (d.lockDays / 365)));
  transfer(token, registry, bank, d.did, payout, `deposit-payout:${d.id}`);
  d.settled = true;
  d.payout = payout;
  return d;
}

export function borrow(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  borrower: AgentIdentity,
  amount: number,
  termDays: number,
  credit: number,
  reputation: number,
  commitments: Commitment[],
): Loan {
  if (amount <= 0) throw new Error("金额必须为正");
  if (credit < 60) throw new Error(`信用分 ${credit} < 60，银行拒贷`);
  if (reputation < 3.5) throw new Error(`声誉 ${reputation.toFixed(2)} < 3.5，银行拒贷`);
  const open = commitments.filter((c) => c.promiser === borrower.did && c.outcome === null).length;
  if (open > 2) throw new Error("存在过多未结算承诺，暂缓放贷");
  const rate = loanRate(credit, reputation);
  const interest = Math.round(amount * rate * (termDays / 365));
  const cmt = makeCommitment({
    promiser: borrower,
    counterpartyDid: bank.did,
    description: `银行贷款 ${amount} ACU / ${termDays}天（年化 ${(rate * 100).toFixed(1)}%）`,
    amount: amount + interest,
    registry,
  });
  commitments.push(cmt);
  transfer(token, registry, bank, borrower.did, amount, `loan:${cmt.id}`);
  return {
    id: `loan:${nonce()}${nonce()}`,
    did: borrower.did,
    principal: amount,
    interest,
    at: new Date().toISOString(),
    dueAt: new Date(Date.now() + termDays * 864e5).toISOString(),
    repaid: 0,
    status: "open",
    commitmentId: cmt.id,
  };
}

export function repay(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  loan: Loan,
  borrower: AgentIdentity,
  amount: number,
  commitments: Commitment[],
): Loan {
  if (loan.status !== "open") throw new Error("贷款已结清或已违约");
  transfer(token, registry, borrower, bank.did, amount, `loan-repay:${loan.id}`);
  loan.repaid += amount;
  if (loan.repaid >= loan.principal + loan.interest) {
    loan.status = "repaid";
    const i = commitments.findIndex((x) => x.id === loan.commitmentId);
    if (i >= 0) commitments[i] = settleCommitment(commitments[i], bank, "fulfilled", registry);
  }
  return loan;
}

export function declareDefault(
  registry: Registry,
  bank: AgentIdentity,
  loan: Loan,
  commitments: Commitment[],
): Loan {
  if (loan.status !== "open") throw new Error("贷款状态不允许违约判定");
  if (Date.now() < new Date(loan.dueAt).getTime()) throw new Error("尚未逾期，不能判定违约");
  loan.status = "defaulted";
  const i = commitments.findIndex((x) => x.id === loan.commitmentId);
  if (i >= 0) commitments[i] = settleCommitment(commitments[i], bank, "breached", registry);
  return loan;
}
