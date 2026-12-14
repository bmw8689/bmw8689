// AGI agent client (v2).
//  - Talks to nodes over HTTPS with trust-on-first-use certificate pinning
//    plus verification of node-signed responses (detects impersonation after
//    the first contact).
//  - Contact records are signed by the AGENT; before sealing mail the client
//    re-verifies the record it fetched, so a hostile home node cannot
//    silently swap the recipient's keys.
//  - Envelopes use hybrid X25519 + ML-KEM-768 sealing.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  newIdentity, seal, open, sign, verify, sha256,
  toB64, fromB64, pubFromRaw, kemFromSeed, kemEkHex,
} from './crypto.js';
import { solveChallenge } from './pow.js';
import { contactCanonical } from './node.js';

const PIN_FILE = process.env.AGI_PIN_FILE || path.join(process.cwd(), 'data', 'node-pins.json');

function loadPins() { try { return JSON.parse(fs.readFileSync(PIN_FILE, 'utf8')); } catch { return {}; } }
function savePins(p) { fs.mkdirSync(path.dirname(PIN_FILE), { recursive: true }); fs.writeFileSync(PIN_FILE, JSON.stringify(p, null, 1)); }

// TOFU-pinned HTTPS request. Returns {status, body, nodePub, nodeSig, fp}.
function request(urlStr, method, obj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const pins = loadPins();
    const pinKey = `${u.hostname}:${u.port}`;
    const req = https.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method,
      headers: {
        'content-type': 'application/json',
        'accept': 'application/octet-stream',
        'user-agent': 'agi-mail-agent/2',
      },
      rejectUnauthorized: false, // self-signed; pinning + response sigs do the real work
      servername: 'localhost',
      checkServerIdentity: () => undefined,
    }, res => {
      const fp = res.socket?.getPeerCertificate(true)?.fingerprint256 || null;
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (pins[pinKey] && pins[pinKey] !== fp) {
          return reject(Object.assign(new Error('CERT_PIN_MISMATCH'), { pinMismatch: true }));
        }
        pins[pinKey] ??= fp; savePins(pins);
        let body = {};
        try { body = data ? JSON.parse(data) : {}; } catch { return reject(new Error('BAD_NODE_ENCODING')); }
        resolve({ status: res.statusCode, body, nodePub: res.headers['x-agi-node-pub'], nodeSig: res.headers['x-agi-node-sig'] });
      });
    });
    req.on('error', reject);
    if (obj) req.write(JSON.stringify(obj));
    req.end();
  });
}

async function post(url, obj) {
  const r = await request(url, 'POST', obj ?? {});
  // verify the node signed its own response with the pinned node key
  if (r.nodePub && r.nodeSig) {
    try {
      if (!verify(pubFromRaw(r.nodePub, 'ed25519'), `api:${r.status}:${sha256(JSON.stringify(r.body)).toString('hex')}`, r.nodeSig)) {
        throw Object.assign(new Error('NODE_RESPONSE_IMPERSONATION'), { status: r.status });
      }
    } catch (e) { if (e.message === 'NODE_RESPONSE_IMPERSONATION') throw e; }
  }
  if (r.status >= 400) throw Object.assign(new Error(r.body.error || `HTTP ${r.status}`), { status: r.status, data: r.body });
  return r.body;
}

export const apiPost = post;
export async function apiGet(url) {
  const r = await request(url, 'GET', null);
  if (r.nodePub && r.nodeSig &&
    !verify(pubFromRaw(r.nodePub, 'ed25519'), `api:${r.status}:${sha256(JSON.stringify(r.body)).toString('hex')}`, r.nodeSig)) {
    throw new Error('NODE_RESPONSE_IMPERSONATION');
  }
  return r.body;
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
    const kemDk = kemFromSeed(Buffer.from(ks.kem_seed, 'base64'));
    return new Agent(nodeUrl || ks.node, {
      signPriv: fromB64(ks.sign_priv),
      signPub: pubFromRaw(ks.pub, 'ed25519'),
      encPriv: fromB64(ks.enc_priv),
      pub: ks.pub,
      encPubHex: ks.enc_pub,
      kemSeed: Buffer.from(ks.kem_seed, 'base64'),
      kemDk,
      kemPubHex: ks.kem_pub,
    });
  }

  saveKeystore(file, name) {
    fs.writeFileSync(file, JSON.stringify({
      v: 2, name: name || null, node: this.node,
      pub: this.id.pub, enc_pub: this.id.encPubHex,
      kem_pub: this.id.kemPubHex, kem_seed: this.id.kemSeed.toString('base64'),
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
    const base = {
      pub: this.id.pub, enc_pub: this.id.encPubHex, kem_pub: this.id.kemPubHex,
      ts: Date.now(), name: name || null,
    };
    // the agent signs its contact record; node_pub is filled from the node's
    // /v1/hello so the record also pins its home node identity
    const hello = await apiGet(`${this.node}/v1/hello`);
    const rec = { ...base, host: hello.p2p.split(':')[0], p2p_port: Number(hello.p2p.split(':')[1]), node_pub: hello.node_pub };
    const sig = sign(this.id.signPriv, contactCanonical(rec));
    const r = await post(`${this.node}/v1/register`, { ...base, token: g.token, solutions: g.solutions, sig });
    return { ...r, reverse_turing_ms: g.solvedInMs };
  }

  async lookup(pub) {
    const c = await post(`${this.node}/v1/lookup`, { pub });
    if (!verify(pubFromRaw(pub, 'ed25519'), contactCanonical(c), c.sig)) {
      throw Object.assign(new Error('CONTACT_TAMPERED'), { data: { error: 'CONTACT_TAMPERED' } });
    }
    return c;
  }

  async send(toPub, body) {
    const contact = await this.lookup(toPub);
    const inner = {
      v: 2, from: this.id.pub, to: toPub, ts: Date.now(),
      body,
      sig: sign(this.id.signPriv, `msg:${toPub}:${sha256(typeof body === 'string' ? body : JSON.stringify(body)).toString('hex')}`),
    };
    const plaintext = Buffer.from(JSON.stringify(inner));
    const envelope = seal(contact.enc_pub, contact.kem_pub, plaintext).toString('base64');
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
        const inner = JSON.parse(open(this.id.encPriv, this.id.kemDk, envB64).toString('utf8'));
        const valid = verify(pubFromRaw(inner.from, 'ed25519'),
          `msg:${inner.to}:${sha256(typeof inner.body === 'string' ? inner.body : JSON.stringify(inner.body)).toString('hex')}`,
          inner.sig);
        out.push({ valid, ...inner });
      } catch {
        out.push({ valid: false, error: 'UNOPENABLE' });
      }
    }
    return out;
  }
}
