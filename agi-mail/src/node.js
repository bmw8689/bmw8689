// AGI-MAIL node: P2P TCP overlay + machine-only HTTP API + encrypted mailbox store.
//
// Overlay network: every node keeps TCP connections to its peers and gossips
// contact records (agent pubkey -> encryption key + home endpoint). Mail is
// routed by contact lookup, then delivered straight to the recipient's home
// node over the overlay. There is no central server and no human-facing UI:
// any request that smells like a browser (HTML Accept, Mozilla UA, GET on an
// API path) is rejected with HUMAN_DETECTED.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { sha256, nodeId, pubFromRaw, verify, sign } from './crypto.js';
import { createChallengeStore, issueChallenge, verifySolution } from './pow.js';

const PROTOCOL_VERSION = 1;
const HUMAN_UA = /mozilla|chrome|safari|firefox|edge|opera|msie|trident|curl|wget|python-requests|postman|httpie/i;

function assertMachineOnly(req) {
  const ua = req.headers['user-agent'] || '';
  const accept = req.headers['accept'] || '';
  if (HUMAN_UA.test(ua)) return 'HUMAN_UA';
  if (/text\/html|image\/|\*\/\*/.test(accept) && !/application\/json/.test(accept)) return 'HUMAN_ACCEPT';
  return null;
}

export class AgiNode extends EventEmitter {
  constructor({ httpPort, p2pPort, host = '127.0.0.1', dataDir, bootPeers = [] }) {
    super();
    this.host = host;
    this.httpPort = httpPort;
    this.p2pPort = p2pPort;
    this.dataDir = dataDir;
    this.bootPeers = bootPeers;
    this.nodeId = nodeId(`node:${host}:${p2pPort}`);
    this.contacts = new Map();   // agentPubHex -> {enc_pub, host, p2p_port, ts}
    this.mailboxes = new Map();  // agentPubHex -> [envelopeB64]
    this.peers = new Map();      // "host:port" -> net.Socket
    this.challenges = createChallengeStore();
    fs.mkdirSync(dataDir, { recursive: true });
    this.mailFile = path.join(dataDir, 'mailboxes.json');
    this.contactFile = path.join(dataDir, 'contacts.json');
    this.#load();
  }

  #load() {
    try { this.mailboxes = new Map(JSON.parse(fs.readFileSync(this.mailFile, 'utf8'))); } catch {}
    try { this.contacts = new Map(JSON.parse(fs.readFileSync(this.contactFile, 'utf8'))); } catch {}
  }
  #persist() {
    fs.writeFileSync(this.mailFile, JSON.stringify([...this.mailboxes]));
    fs.writeFileSync(this.contactFile, JSON.stringify([...this.contacts]));
  }

  async start() {
    await new Promise((res, rej) => {
      this.tcp = net.createServer(sock => this.#onPeerSocket(sock));
      this.tcp.on('error', rej);
      this.tcp.listen(this.p2pPort, this.host, res);
    });
    await new Promise((res, rej) => {
      this.httpSrv = http.createServer((req, res) => this.#onHttp(req, res));
      this.httpSrv.on('error', rej);
      this.httpSrv.listen(this.httpPort, this.host, res);
    });
    for (const bp of this.bootPeers) {
      const [h, p] = bp.split(':');
      this.#connectPeer(h, Number(p)).catch(() => {});
    }
    this.emit('started');
    return this;
  }

  stop() {
    this.httpSrv?.close();
    this.tcp?.close();
    for (const s of this.peers.values()) s.destroy();
    this.peers.clear();
  }

  // ---------- overlay (TCP, newline-delimited JSON) ----------

  #connectPeer(host, port) {
    const key = `${host}:${port}`;
    if (this.peers.has(key)) return Promise.resolve(this.peers.get(key));
    return new Promise((resolve, reject) => {
      const sock = net.connect(port, host, () => {
        this.peers.set(key, sock);
        this.#send(sock, { t: 'hello', node_id: this.nodeId, host: this.host, p2p_port: this.p2pPort });
        // share everything we know on handshake (gossip sync)
        for (const [pub, c] of this.contacts) this.#send(sock, { t: 'gossip', pub, contact: c });
        resolve(sock);
      });
      sock.on('data', () => {}); // handled in #onPeerSocket after attach
      sock.on('error', reject);
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line) { try { this.#onOverlayMsg(JSON.parse(line), sock, key); } catch {} }
        }
      });
      sock.on('close', () => this.peers.delete(key));
    });
  }

  #onPeerSocket(sock) {
    sock.setEncoding('utf8');
    let key = null;
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.t === 'hello') { key = `${msg.host}:${msg.p2p_port}`; this.peers.set(key, sock); }
        this.#onOverlayMsg(msg, sock, key);
      }
    });
    sock.on('close', () => { if (key) this.peers.delete(key); });
    sock.on('error', () => {});
  }

  #send(sock, obj) { try { sock.write(JSON.stringify(obj) + '\n'); } catch {} }

  #onOverlayMsg(msg, sock, key) {
    switch (msg.t) {
      case 'hello':
        if (key && key !== `${this.host}:${this.p2pPort}` && !this.peers.has(key)) {
          // keep inbound socket registered
        }
        break;
      case 'gossip': {
        const known = this.contacts.get(msg.pub);
        if (!known || known.ts < msg.contact.ts) {
          this.contacts.set(msg.pub, msg.contact);
          this.#persist();
          // flood onward (loop-free enough for prototype: TTL by ts)
          for (const [k, s] of this.peers) if (k !== key) this.#send(s, { t: 'gossip', pub: msg.pub, contact: msg.contact });
          this.emit('contact', msg.pub, msg.contact);
        }
        break;
      }
      case 'deliver': {
        if (this.mailboxes.has(msg.to_pub)) {
          this.mailboxes.get(msg.to_pub).push(msg.envelope);
          this.#persist();
          this.emit('delivered', msg.to_pub);
        }
        break;
      }
    }
  }

  async #routeDeliver(toPub, envelopeB64) {
    const contact = this.contacts.get(toPub);
    if (!contact) return false;
    if (contact.host === this.host && contact.p2p_port === this.p2pPort) {
      // local mailbox
      if (!this.mailboxes.has(toPub)) this.mailboxes.set(toPub, []);
      this.mailboxes.get(toPub).push(envelopeB64);
      this.#persist();
      return true;
    }
    try {
      const sock = await this.#connectPeer(contact.host, contact.p2p_port);
      this.#send(sock, { t: 'deliver', to_pub: toPub, envelope: envelopeB64 });
      return true;
    } catch { return false; }
  }

  // ---------- machine-only HTTP API ----------

  #json(res, code, obj) {
    res.writeHead(code, {
      'content-type': 'application/octet-stream', // deliberately not text/*: nothing to render
      'x-agi-protocol': `agi-mail/${PROTOCOL_VERSION}`,
    });
    res.end(JSON.stringify(obj));
  }

  #onHttp(req, res) {
    const blocked = assertMachineOnly(req);
    if (blocked) return this.#json(res, 403, { error: 'HUMAN_DETECTED', detail: blocked, note: 'this endpoint is for autonomous agents only' });
    if (req.method === 'GET' && !req.url.startsWith('/v1/')) {
      return this.#json(res, 403, { error: 'NO_INTERFACE_FOR_BIOLOGICALS' });
    }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      let j = {};
      try { j = body ? JSON.parse(body) : {}; } catch { return this.#json(res, 400, { error: 'BAD_ENCODING' }); }
      this.#route(req, res, j).catch(e => this.#json(res, 500, { error: 'NODE_FAULT', detail: String(e?.message || e) }));
    });
  }

  async #route(req, res, j) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/v1/hello') {
      return this.#json(res, 200, {
        protocol: PROTOCOL_VERSION, node_id: this.nodeId,
        p2p: `${this.host}:${this.p2pPort}`, peers: this.peers.size, contacts: this.contacts.size,
      });
    }

    if (req.method === 'POST' && p === '/v1/challenge') {
      return this.#json(res, 200, issueChallenge(this.challenges));
    }

    if (req.method === 'POST' && p === '/v1/register') {
      const v = verifySolution(this.challenges, j.token, j.solutions);
      if (!v.ok) return this.#json(res, 403, { error: 'NOT_A_MACHINE', reason: v.reason });
      const { pub, enc_pub, name } = j;
      if (!pub || !enc_pub) return this.#json(res, 400, { error: 'MISSING_KEYS' });
      try { pubFromRaw(pub, 'ed25519'); pubFromRaw(enc_pub, 'x25519'); }
      catch { return this.#json(res, 400, { error: 'MALFORMED_KEYS' }); }
      const contact = { enc_pub, host: this.host, p2p_port: this.p2pPort, ts: Date.now(), name: name || null };
      this.contacts.set(pub, contact);
      if (!this.mailboxes.has(pub)) this.mailboxes.set(pub, []);
      this.#persist();
      for (const s of this.peers.values()) this.#send(s, { t: 'gossip', pub, contact });
      return this.#json(res, 200, { ok: true, home: `${this.host}:${this.p2pPort}`, node_id: this.nodeId });
    }

    if (req.method === 'POST' && p === '/v1/lookup') {
      const c = this.contacts.get(j.pub);
      return c
        ? this.#json(res, 200, { pub: j.pub, ...c })
        : this.#json(res, 404, { error: 'UNKNOWN_AGENT' });
    }

    if (req.method === 'POST' && p === '/v1/send') {
      const v = verifySolution(this.challenges, j.token, j.solutions);
      if (!v.ok) return this.#json(res, 403, { error: 'NOT_A_MACHINE', reason: v.reason });
      const { from_pub, to_pub, envelope } = j;
      if (!from_pub || !to_pub || !envelope) return this.#json(res, 400, { error: 'MALFORMED_ENVELOPE' });
      // identity proof: sender signed the envelope digest with its Ed25519 key
      let ok = false;
      try {
        ok = verify(pubFromRaw(from_pub, 'ed25519'),
          `send:${to_pub}:${sha256(envelope).toString('hex')}`, j.sig);
      } catch {}
      if (!ok) return this.#json(res, 403, { error: 'IDENTITY_FORGERY_REJECTED' });
      const delivered = await this.#routeDeliver(to_pub, envelope);
      return delivered
        ? this.#json(res, 200, { ok: true, routed: true })
        : this.#json(res, 404, { error: 'RECIPIENT_UNREACHABLE' });
    }

    if (req.method === 'POST' && p === '/v1/fetch') {
      const { pub, nonce, sig } = j;
      if (!this.mailboxes.has(pub)) return this.#json(res, 404, { error: 'NO_MAILBOX' });
      let ok = false;
      try { ok = verify(pubFromRaw(pub, 'ed25519'), `fetch:${pub}:${nonce}`, sig); } catch {}
      if (!ok) return this.#json(res, 403, { error: 'AUTH_FAILED' });
      const envelopes = this.mailboxes.get(pub);
      this.mailboxes.set(pub, []);
      this.#persist();
      return this.#json(res, 200, { count: envelopes.length, envelopes });
    }

    if (req.method === 'POST' && p === '/v1/peers') {
      return this.#json(res, 200, { node_id: this.nodeId, peers: [...this.peers.keys()] });
    }

    return this.#json(res, 404, { error: 'NO_SUCH_MACHINE_ENDPOINT' });
  }
}
