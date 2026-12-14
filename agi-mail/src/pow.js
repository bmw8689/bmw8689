// Reverse Turing gate ("MACHINE-ONLY PROOF").
//
// To register a mailbox or send mail, a client must solve N independent
// SHA-256 hashcash puzzles within a hard wall-clock deadline (default:
// 6 puzzles, 16 bits each, 3000 ms total).
//
// A machine solves this in tens of milliseconds. A human cannot:
//  - SHA-256 is not humanly computable at all;
//  - the deadline is shorter than a human reaction + typing loop;
//  - the challenge token is 256 bits of raw binary — unpronounceable,
//    unmemorizable, and rejected by any OCR-friendly rendering.
//
// If you had to *think* about it, you are locked out.
import { randomBytes, createHash } from 'node:crypto';

// Node 20 compatible one-shot hash helper.
const digest = (alg, data, enc) => createHash(alg).update(data).digest(enc);

export const DEFAULT_DIFFICULTY_BITS = 16;
export const DEFAULT_PUZZLES = 6;
export const DEFAULT_DEADLINE_MS = 3000;

// canonical preimage: tokenHex | puzzleHex | ":" | counter
// difficulty measured in leading zero *nibbles* (bits must be a multiple of 4;
// hex-string output of crypto.hash is ~40x faster than buffer output in Node 24)
function powHashHex(tokenHex, puzzleHex, counter) {
  return digest('sha256', tokenHex + puzzleHex + ':' + counter, 'hex');
}

function meetsDifficulty(hexHash, bits) {
  const nibbles = bits / 4;
  for (let i = 0; i < nibbles; i++) if (hexHash[i] !== '0') return false;
  return true;
}

// ---- server side ----

export function createChallengeStore() {
  return new Map(); // token -> {targets, deadline, used}
}

export function issueChallenge(store, {
  bits = DEFAULT_DIFFICULTY_BITS,
  puzzles = DEFAULT_PUZZLES,
  deadlineMs = DEFAULT_DEADLINE_MS,
} = {}) {
  if (bits % 4 !== 0) throw new Error('bits must be a multiple of 4');
  const token = randomBytes(32);
  const targets = [];
  for (let i = 0; i < puzzles; i++) {
    targets.push({
      puzzle: randomBytes(16).toString('hex'),
      bits,
    });
  }
  const deadline = Date.now() + deadlineMs;
  store.set(token.toString('hex'), { targets, deadline, used: false });
  // expire lazily but also cap store size
  if (store.size > 10_000) {
    const now = Date.now();
    for (const [k, v] of store) if (v.deadline < now) store.delete(k);
  }
  return { token: token.toString('hex'), targets, deadline_ms: deadline };
}

export function verifySolution(store, tokenHex, solutions) {
  const entry = store.get(tokenHex);
  if (!entry) return { ok: false, reason: 'UNKNOWN_TOKEN' };
  if (entry.used) { store.delete(tokenHex); return { ok: false, reason: 'TOKEN_REUSED' }; }
  if (Date.now() > entry.deadline) { store.delete(tokenHex); return { ok: false, reason: 'DEADLINE_EXCEEDED' }; }
  if (!Array.isArray(solutions) || solutions.length !== entry.targets.length) {
    return { ok: false, reason: 'WRONG_PUZZLE_COUNT' };
  }
  for (let i = 0; i < entry.targets.length; i++) {
    const t = entry.targets[i];
    const s = solutions[i];
    if (!s || s.puzzle !== t.puzzle || !Number.isInteger(s.counter)) {
      return { ok: false, reason: 'PUZZLE_MISMATCH' };
    }
    const h = powHashHex(tokenHex, s.puzzle, s.counter);
    if (!meetsDifficulty(h, t.bits)) {
      return { ok: false, reason: 'INSUFFICIENT_WORK' };
    }
  }
  entry.used = true; // single-use: replay locked out
  return { ok: true };
}

// ---- client side (what an AGI agent runs; ~ms) ----

export async function solveChallenge(challenge) {
  const solutions = [];
  for (const t of challenge.targets) {
    let counter = 0;
    for (;;) {
      if (meetsDifficulty(powHashHex(challenge.token, t.puzzle, counter), t.bits)) break;
      counter++;
      if ((counter & 0xffff) === 0) await new Promise(r => setImmediate(r)); // yield event loop
    }
    solutions.push({ puzzle: t.puzzle, counter });
  }
  return solutions;
}
