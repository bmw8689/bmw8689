// AGI-MAIL node (v2, hardened):
//  - P2P overlay runs over TLS with an application-level node authentication
//    handshake (Ed25519 challenge-response binding node_id to the session),
//    so a data center cannot silently impersonate a node mid-connection.
//  - Contact records are signed by the AGENT, never trusted from the node:
//    a malicious/compromised relay cannot redirect mail (addressing is
//    trustless; it can only censor).
//  - The machine API runs over HTTPS and signs responses with the node key.
//  - No human-facing UI: browser-like requests get HUMAN_DETECTED.
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  sha256, nodeId, pubFromRaw, verify, sign, toB64, fromB64,
} from './crypto.js';
import { createChallengeStore, issueChallenge, verifySolution } from './pow.js';

const PROTOCOL_VERSION = 2;
const HUMAN_UA = /mozilla|chrome|safari|firefox|edge|opera|msie|trident|curl|wget|python-requests|postman|httpie/i;

export function contactCanonical(c) {
  return `contact:${c.pub}:${c.enc_pub}:${c.kem_pub}:${c.host}:${c.p2p_port}:${c.ts}:${c.node_pub}`;
}

function assertMachineOnly(req) {
  const ua = req.headers['user-agent'] || '';
  const accept = req.headers['accept'] || '';
  if (HUMAN_UA.test(ua)) return 'HUMAN_UA';
  if (/text\/html|image\/|\*\/\*/.test(accept) && !/application\/json/.test(accept)) return 'HUMAN_ACCEPT';
  return null;
}

function ensureNodeKey(dataDir) {
  const f = path.join(dataDir, 'node-key.json');
  if (fs.existsSync(f)) {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { priv: fromB64(j.priv), pub: j.pub };
  }
  const kp = generateKeyPairSync('ed25519');
  const pub = require_raw(kp.publicKey);
  fs.writeFileSync(f, JSON.stringify({ pub, priv: toB64(kp.privateKey) }), { mode: 0o600 });
  return { priv: kp.privateKey, pub };
}
function require_raw(pubKeyObject) {
  const der = pubKeyObject.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32).toString('hex');
}

function ensureCert(dataDir) {
  const key = path.join(dataDir, 'tls-key.pem');
  const cert = path.join(dataDir, 'tls-cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519',
      '-keyout', key, '-out', cert, '-days', '3650', '-nodes',
      '-subj', '/CN=agi-node',
      '-addext', 'subjectAltName=IP:127.0.0.1,IP:0.0.0.0,DNS:localhost'],
      { stdio: 'pipe' });
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

export class AgiNode extends EventEmitter {
  constructor({ httpPort, p2pPort, host = '127.0.0.1', dataDir, bootPeers = [], platformMode = false }) {
    super();
    this.host = host;
    this.httpPort = httpPort;
    this.p2pPort = p2pPort;
    this.platformMode = platformMode; // behind a TLS-terminating gateway: single HTTP port, no overlay
    this.dataDir = dataDir;
    this.bootPeers = bootPeers;
    this.contacts = new Map();   // agentPubHex -> signed contact record
    this.mailboxes = new Map();  // agentPubHex -> [envelopeB64]
    this.peers = new Map();      // "host:port" -> tls socket
    this.challenges = createChallengeStore();
    fs.mkdirSync(dataDir, { recursive: true });
    this.nodeKey = ensureNodeKey(dataDir);
    this.nodePub = this.nodeKey.pub;
    this.nodeId = nodeId(this.nodePub);
    this.cert = platformMode ? null : ensureCert(dataDir);
    this.mailFile = path.join(dataDir, 'mailboxes.json');
    this.contactFile = path.join(dataDir, 'contacts.json');
    this.#load();
  }

  #load() {
    try { this.mailboxes = new Map(JSON.parse(fs.readFileSync(this.mailFile, 'utf8'))); } catch {}
    try {
      this.contacts = new Map(JSON.parse(fs.readFileSync(this.contactFile, 'utf8')));
      // re-verify persisted records: refuse to resurrect tampered storage
      for (const [pub, c] of this.contacts) if (!this.#contactValid(pub, c)) this.contacts.delete(pub);
    } catch {}
  }
  #persist() {
    fs.writeFileSync(this.mailFile, JSON.stringify([...this.mailboxes]));
    fs.writeFileSync(this.contactFile, JSON.stringify([...this.contacts]));
  }

  #contactValid(pub, c) {
    try { return verify(pubFromRaw(pub, 'ed25519'), contactCanonical({ ...c, pub }), c.sig); }
    catch { return false; }
  }

  async start() {
    if (!this.platformMode) {
      await new Promise((res, rej) => {
        this.tcp = tls.createServer({ key: this.cert.key, cert: this.cert.cert }, sock => this.#onPeerSocket(sock));
        this.tcp.on('error', rej);
        this.tcp.listen(this.p2pPort, this.host, res);
      });
    }
    const handler = (req, res) => this.#onHttp(req, res);
    const srvOpts = this.platformMode ? {} : { key: this.cert.key, cert: this.cert.cert };
    const create = this.platformMode ? http.createServer : https.createServer;
    await new Promise((res, rej) => {
      this.httpSrv = create(srvOpts, handler);
      this.httpSrv.on('error', rej);
      this.httpSrv.listen(this.httpPort, this.platformMode ? '0.0.0.0' : this.host, res);
    });
    if (!this.platformMode) {
      for (const bp of this.bootPeers) {
        const [h, p] = bp.split(':');
        this.#connectPeer(h, Number(p)).catch(() => {});
      }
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

  // ---------- overlay (TLS + authenticated handshake, newline JSON) ----------

  #connectPeer(host, port, expectedNodePub = null) {
    const key = `${host}:${port}`;
    if (this.peers.has(key)) return Promise.resolve(this.peers.get(key));
    return new Promise((resolve, reject) => {
      const sock = tls.connect({
        host, port, key: this.cert.key, cert: this.cert.cert,
        rejectUnauthorized: false, servername: 'localhost', ALPNProtocols: ['agi-mail/2'],
      }, () => {
        this.peers.set(key, sock);
        const nonce = randomBytes(16).toString('hex');
        sock._agi = { authed: false, nonce, expectedNodePub, peerNodePub: null };
        // hello carries our identity + a fresh nonce the peer must sign
        this.#send(sock, { t: 'hello', node_id: this.nodeId, node_pub: this.nodePub,
          host: this.host, p2p_port: this.p2pPort, nonce });
        resolve(sock);
      });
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
      sock.on('error', e => { if (!this.peers.has(key)) reject(e); });
    });
  }

  #onPeerSocket(sock) {
    sock.setEncoding('utf8');
    let key = null;
    let buf = '';
    sock._agi = { authed: false, nonce: null, expectedNodePub: null, peerNodePub: null };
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
    const st = sock._agi;
    switch (msg.t) {
      case 'hello': {
        st.peerNodePub = msg.node_pub;
        // prove possession of the node private key over the initiator's nonce
        this.#send(sock, { t: 'auth', node_pub: this.nodePub,
          sig: sign(this.nodeKey.priv, `node-auth:${msg.nonce}:${msg.node_id}`) });
        // responder trusts this channel too (TOFU; the initiator verified us)
        st.authed = true;
        break;
      }
      case 'auth': {
        if (st.authed) break;
        const ok = verify(pubFromRaw(msg.node_pub, 'ed25519'),
          `node-auth:${st.nonce}:${this.nodeId}`, msg.sig);
        if (!ok) { sock.destroy(); this.emit('auth_failed', key); return; }
        if (st.expectedNodePub && st.expectedNodePub !== msg.node_pub) {
          sock.destroy(); this.emit('auth_mismatch', key); return;
        }
        st.authed = true;
        st.peerNodePub = msg.node_pub;
        this.emit('peer_authed', key, msg.node_pub);
        // share everything we know once the channel is authenticated
        for (const [pub, c] of this.contacts) this.#send(sock, { t: 'gossip', pub, contact: c });
        break;
      }
      case 'gossip': {
        if (!st.authed || !this.#contactValid(msg.pub, msg.contact)) {
          this.emit('gossip_rejected', msg.pub);
          break;
        }
        const known = this.contacts.get(msg.pub);
        if (!known || known.ts < msg.contact.ts) {
          this.contacts.set(msg.pub, msg.contact);
          this.#persist();
          for (const [k, s] of this.peers) if (k !== key && s._agi?.authed) this.#send(s, { t: 'gossip', pub: msg.pub, contact: msg.contact });
          this.emit('contact', msg.pub, msg.contact);
        }
        break;
      }
      case 'deliver': {
        if (!st.authed) break;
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
      if (!this.mailboxes.has(toPub)) this.mailboxes.set(toPub, []);
      this.mailboxes.get(toPub).push(envelopeB64);
      this.#persist();
      return true;
    }
    try {
      const sock = await this.#connectPeer(contact.host, contact.p2p_port, contact.node_pub);
      // wait briefly for the auth handshake to complete
      if (!sock._agi.authed) await new Promise(res => {
        const on = (k, pk) => { if (k === `${contact.host}:${contact.p2p_port}`) { this.off('peer_authed', on); res(); } };
        this.on('peer_authed', on);
        setTimeout(res, 2000);
      });
      if (!sock._agi.authed) return false;
      this.#send(sock, { t: 'deliver', to_pub: toPub, envelope: envelopeB64 });
      return true;
    } catch { return false; }
  }

  // ---------- machine-only HTTPS API ----------

  #json(res, code, obj) {
    // sign the response body with the node key so clients can detect a
    // data-center impersonation of this endpoint (TOFU-pinned node_pub)
    const body = JSON.stringify(obj);
    const node_sig = sign(this.nodeKey.priv, `api:${code}:${sha256(body).toString('hex')}`);
    res.writeHead(code, {
      'content-type': 'application/octet-stream', // nothing to render for humans
      'x-agi-protocol': `agi-mail/${PROTOCOL_VERSION}`,
      'x-agi-node-pub': this.nodePub,
      'x-agi-node-sig': node_sig,
    });
    res.end(body);
  }

  #onHttp(req, res) {
    if (req.method === 'GET' && req.url === '/healthz') { // gateway health probe; carries no data
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end('ok');
    }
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
    const url = new URL(req.url, 'https://x');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/v1/hello') {
      return this.#json(res, 200, {
        protocol: PROTOCOL_VERSION, node_id: this.nodeId, node_pub: this.nodePub,
        p2p: `${this.host}:${this.p2pPort}`, peers: this.peers.size, contacts: this.contacts.size,
      });
    }

    if (req.method === 'POST' && p === '/v1/challenge') {
      return this.#json(res, 200, issueChallenge(this.challenges));
    }

    if (req.method === 'POST' && p === '/v1/register') {
      const v = verifySolution(this.challenges, j.token, j.solutions);
      if (!v.ok) return this.#json(res, 403, { error: 'NOT_A_MACHINE', reason: v.reason });
      const { pub, enc_pub, kem_pub, ts, name } = j;
      if (!pub || !enc_pub || !kem_pub || !ts) return this.#json(res, 400, { error: 'MISSING_KEYS' });
      try { pubFromRaw(pub, 'ed25519'); pubFromRaw(enc_pub, 'x25519'); }
      catch { return this.#json(res, 400, { error: 'MALFORMED_KEYS' }); }
      if (Buffer.from(kem_pub, 'hex').length !== 1184) return this.#json(res, 400, { error: 'MALFORMED_KEM_KEY' });
      const contact = { pub, enc_pub, kem_pub, host: this.host, p2p_port: this.p2pPort, ts, name: name || null, node_pub: this.nodePub, sig: j.sig };
      // the AGENT signs its own contact — the node cannot forge or edit it
      if (!this.#contactValid(pub, contact)) return this.#json(res, 403, { error: 'CONTACT_SIGNATURE_INVALID' });
      this.contacts.set(pub, contact);
      if (!this.mailboxes.has(pub)) this.mailboxes.set(pub, []);
      this.#persist();
      for (const s of this.peers.values()) if (s._agi?.authed) this.#send(s, { t: 'gossip', pub, contact });
      return this.#json(res, 200, { ok: true, home: `${this.host}:${this.p2pPort}`, node_id: this.nodeId, node_pub: this.nodePub });
    }

    if (req.method === 'POST' && p === '/v1/lookup') {
      const c = this.contacts.get(j.pub);
      return c
        ? this.#json(res, 200, { ...c })
        : this.#json(res, 404, { error: 'UNKNOWN_AGENT' });
    }

    if (req.method === 'POST' && p === '/v1/send') {
      const v = verifySolution(this.challenges, j.token, j.solutions);
      if (!v.ok) return this.#json(res, 403, { error: 'NOT_A_MACHINE', reason: v.reason });
      const { from_pub, to_pub, envelope } = j;
      if (!from_pub || !to_pub || !envelope) return this.#json(res, 400, { error: 'MALFORMED_ENVELOPE' });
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
