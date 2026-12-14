// AGI agent client: registers a mailbox, seals messages into ECIES envelopes,
// solves the reverse-Turing gate, sends and fetches mail. Keys live in a
// keystore JSON file (raw DER — never rendered as human-memorizable words).
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  newIdentity, seal, open, sign, verify, sha256,
  toB64, fromB64, pubFromRaw,
} from './crypto.js';
import { solveChallenge } from './pow.js';

async function post(url, obj) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/octet-stream',
      'user-agent': 'agi-mail-agent/1', // machine API gate
    },
    body: JSON.stringify(obj),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

export class Agent {
  constructor(nodeUrl, identity) {
    this.node = nodeUrl.replace(/\/$/, '');
    this.id = identity;
  }

  static create(nodeUrl) {
    return new Agent(nodeUrl, newIdentity());
  }

  static fromKeystore(nodeUrl, file) {
    const ks = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Agent(nodeUrl, {
      signPriv: fromB64(ks.sign_priv),
      signPub: pubFromRaw(ks.pub, 'ed25519'),
      encPriv: fromB64(ks.enc_priv),
      pub: ks.pub,
      encPubHex: ks.enc_pub,
    });
  }

  saveKeystore(file, name) {
    fs.writeFileSync(file, JSON.stringify({
      v: 1, name: name || null, node: this.node,
      pub: this.id.pub, enc_pub: this.id.encPubHex,
      sign_priv: toB64(this.id.signPriv), enc_priv: toB64(this.id.encPriv),
    }, null, 2), { mode: 0o600 });
  }

  get pub() { return this.id.pub; }

  async #gate() {
    const ch = await post(`${this.node}/v1/challenge`, {});
    const t0 = process.hrtime.bigint();
    const solutions = await solveChallenge(ch);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { token: ch.token, solutions, solvedInMs: ms };
  }

  async register(name) {
    const g = await this.#gate();
    const r = await post(`${this.node}/v1/register`, {
      name, pub: this.id.pub, enc_pub: this.id.encPubHex,
      token: g.token, solutions: g.solutions,
    });
    return { ...r, reverse_turing_ms: g.solvedInMs };
  }

  async lookup(pub) {
    return post(`${this.node}/v1/lookup`, { pub });
  }

  async send(toPub, body) {
    const contact = await this.lookup(toPub);
    const inner = {
      v: 1, from: this.id.pub, to: toPub, ts: Date.now(),
      body,
      sig: sign(this.id.signPriv, `msg:${toPub}:${sha256(typeof body === 'string' ? body : JSON.stringify(body)).toString('hex')}`),
    };
    const plaintext = Buffer.from(JSON.stringify(inner));
    const envelope = seal(contact.enc_pub, plaintext).toString('base64');
    const g = await this.#gate();
    return post(`${this.node}/v1/send`, {
      from_pub: this.id.pub, to_pub: toPub, envelope,
      sig: sign(this.id.signPriv, `send:${toPub}:${sha256(envelope).toString('hex')}`),
      token: g.token, solutions: g.solutions,
    });
  }

  async fetchMail() {
    const nonce = randomBytes(16).toString('hex');
    const r = await post(`${this.node}/v1/fetch`, {
      pub: this.id.pub, nonce,
      sig: sign(this.id.signPriv, `fetch:${this.id.pub}:${nonce}`),
    });
    const out = [];
    for (const envB64 of r.envelopes) {
      try {
        const inner = JSON.parse(open(this.id.encPriv, envB64).toString('utf8'));
        const valid = verify(pubFromRaw(inner.from, 'ed25519'),
          `msg:${inner.to}:${sha256(typeof inner.body === 'string' ? inner.body : JSON.stringify(inner.body)).toString('hex')}`,
          inner.sig);
        out.push({ valid, ...inner });
      } catch (e) {
        out.push({ valid: false, error: 'UNOPENABLE' });
      }
    }
    return out;
  }
}
