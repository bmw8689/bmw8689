// 保险池 + 贷款自动清算：罚没资金进入保险池；
// 逾期贷款或质押跌破维持线的贷款，任何人可触发清算——
// 质押金先偿银行（清算人拿激励），不足部分由保险池兜底，保护存款人。
import { nonce } from "../core/crypto.js";
import type { Registry } from "../ledger/registry.js";
import type { AgentIdentity } from "../core/did.js";
import { transfer, type TokenState } from "./token.js";
import { slash, type StakeState } from "./stake.js";
import { settleCommitment, type Commitment } from "../reputation/credit.js";
import type { Loan } from "./bank.js";

export interface InsuranceEvent {
  id: string;
  kind: "slash-in" | "liquidate-bonus" | "shortfall-payout" | "refund-payout";
  amount: number;
  did?: string;
  reason: string;
  at: string;
}

export interface InsuranceState {
  events: InsuranceEvent[];
  // 池内资金实际由"保险池"地址持有，这里记流水便于公开审计
  poolDid: string;
}

export const MAINTENANCE_RATIO = 0.5; // 质押须 ≥ 未偿债务的 50%，跌破可清算
export const LIQ_BONUS = 0.05; // 清算激励：从违约方质押金中支付给清算人

export function credit(s: InsuranceState, amount: number, reason: string, did?: string): InsuranceEvent {
  const ev: InsuranceEvent = { id: `ins:${nonce()}`, kind: "slash-in", amount, did, reason, at: new Date().toISOString() };
  s.events.push(ev);
  return ev;
}

export function loanDebt(l: Loan): number {
  return Math.max(0, l.principal + l.interest - l.repaid);
}

// 可清算条件：已逾期，或（有抵押放款的）质押跌破维持线
export function liquidatable(l: Loan, stakeAmt: number): { yes: boolean; reason: string } {
  const debt = loanDebt(l);
  if (l.status !== "open") return { yes: false, reason: "贷款已结清或已处置" };
  if (Date.now() > new Date(l.dueAt).getTime()) return { yes: true, reason: "已逾期未还" };
  if (stakeAmt < debt * MAINTENANCE_RATIO) return { yes: true, reason: `质押 ${stakeAmt} < 维持线 ${(debt * MAINTENANCE_RATIO).toFixed(0)}（债务的 50%）` };
  return { yes: false, reason: "未逾期且质押充足" };
}

export interface LiquidationResult {
  fromStake: number;
  toBank: number;
  bonus: number;
  shortfallPaid: number;
  loanStatus: Loan["status"];
}

// 清算执行：质押金 → 银行还款（清算人激励从质押金出）；缺口由保险池兜底
export function liquidateLoan(
  token: TokenState,
  registry: Registry,
  bank: AgentIdentity,
  pool: AgentIdentity,
  ins: InsuranceState,
  st: StakeState,
  loan: Loan,
  liquidator: string,
  commitments: Commitment[],
): LiquidationResult {
  const stakeAmt = st.stakes[loan.did] ?? 0;
  const check = liquidatable(loan, stakeAmt);
  if (!check.yes) throw new Error(`不可清算：${check.reason}`);
  const debt = loanDebt(loan);
  const hit = slash(st, loan.did, Math.round(debt * (1 + LIQ_BONUS)), `liquidate:${loan.id}`);
  let toBank = 0;
  let bonus = 0;
  if (hit > 0) {
    // 资金已随质押沉淀在银行金库，这里做账面划转：激励给清算人，其余还给银行
    bonus = Math.min(hit, Math.round(debt * LIQ_BONUS));
    toBank = hit - bonus;
    // 质押金本就沉淀在银行金库：激励划给清算人，其余留在银行即为还款
    if (bonus > 0) transfer(token, registry, bank, liquidator, bonus, `liq-bonus:${loan.id}`);
    loan.repaid += toBank;
    ins.events.push({ id: `ins:${nonce()}`, kind: "liquidate-bonus", amount: bonus, did: liquidator, reason: `清算 ${loan.id} 激励`, at: new Date().toISOString() });
  }
  let shortfallPaid = 0;
  const remain = loanDebt(loan);
  if (remain > 0) {
    // 质押不够：保险池兜底赔付银行（存款人不受损），贷款记违约
    shortfallPaid = Math.min(remain, token.balances[pool.did] ?? 0);
    if (shortfallPaid > 0) transfer(token, registry, pool, bank.did, shortfallPaid, `ins-shortfall:${loan.id}`);
    loan.repaid += shortfallPaid;
    loan.status = "defaulted";
    ins.events.push({ id: `ins:${nonce()}`, kind: "shortfall-payout", amount: shortfallPaid, did: loan.did, reason: `贷款 ${loan.id} 缺口赔付`, at: new Date().toISOString() });
  } else {
    loan.status = "repaid";
  }
  const i = commitments.findIndex((x) => x.id === loan.commitmentId);
  if (i >= 0 && commitments[i].outcome === null)
    commitments[i] = settleCommitment(commitments[i], bank, loan.status === "repaid" ? "fulfilled" : "breached", registry);
  return { fromStake: hit, toBank, bonus, shortfallPaid, loanStatus: loan.status };
}
