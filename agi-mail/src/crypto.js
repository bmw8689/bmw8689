// Core cryptography for AGI-MAIL (v2, post-quantum hardened).
// Identity: Ed25519 (sign). Envelope: HYBRID ECIES —
//   X25519 ECDH  ||  ML-KEM-768 KEM  -> HKDF-SHA256 -> AES-256-GCM.
// An attacker must break BOTH the elliptic-curve and the lattice problem to
// recover a session key; quantum progress on one leaves the other intact.
// No human-readable mnemonics are ever shown: keys are raw high-entropy DER.
import {
  generateKeyPairSync, createPublicKey, createPrivateKey,
  diffieHellman, randomBytes, createHash,
  createCipheriv, createDecipheriv,
  sign as edSign, verify as edVerify, hkdfSync,
} from 'node:crypto';
import { keygen, encapsulate, decapsulate } from 'mlkem768';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
export const KEM_CT_LEN = 1088;   // ML-KEM-768 ciphertext
export const KEM_EK_LEN = 1184;   // ML-KEM-768 encapsulation key

export function rawPub(pubKeyObject) {
  const der = pubKeyObject.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

export function pubFromRaw(hex, type) {
  const prefix = type === 'ed25519' ? SPKI_ED25519_PREFIX : SPKI_X25519_PREFIX;
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(hex, 'hex')]),
    format: 'der', type: 'spki',
  });
}

export function toB64(keyObject) {
  return keyObject.export({ type: 'pkcs8', format: 'der' }).toString('base64');
}
export function fromB64(b64) {
  return createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
}

export function sha256(...bufs) {
  const h = createHash('sha256');
  for (const b of bufs) h.update(typeof b === 'string' ? Buffer.from(b) : b);
  return h.digest();
}

export function nodeId(identityPubHex) {
  return sha256('agi-mail/node:' + identityPubHex).toString('hex');
}

// ---- ML-KEM-768 helpers (deterministic keygen from a 64-byte seed) ----

export function kemGenerate() {
  const seed = randomBytes(64);
  return { seed, dk: keygen(new Uint8Array(seed)) };
}
export function kemFromSeed(seedBuf) {
  return keygen(new Uint8Array(seedBuf));
}
export function kemEkHex(dk) {
  return Buffer.from(dk.ek).toString('hex');
}

export function newIdentity() {
  const id = generateKeyPairSync('ed25519');
  const enc = generateKeyPairSync('x25519');
  const kem = kemGenerate();
  return {
    signPriv: id.privateKey,
    signPub: id.publicKey,
    encPriv: enc.privateKey,
    encPub: enc.publicKey,
    pub: rawPub(id.publicKey).toString('hex'),   // identity public key (hex)
    encPubHex: rawPub(enc.publicKey).toString('hex'),
    kemSeed: kem.seed,                            // regenerate dk deterministically
    kemDk: kem.dk,
    kemPubHex: kemEkHex(kem.dk),                  // ek, shared in contact records
  };
}

export function sign(privKeyObject, data) {
  return edSign(null, typeof data === 'string' ? Buffer.from(data) : data, privKeyObject).toString('base64');
}

export function verify(pubKeyObject, data, sigB64) {
  try {
    // Node >= 24: verify(algorithm, data, publicKey, signature)
    return edVerify(null,
      typeof data === 'string' ? Buffer.from(data) : data,
      pubKeyObject, Buffer.from(sigB64, 'base64'));
  } catch { return false; }
}

// Hybrid seal.
// Layout: eph_x25519(32) | kem_ct(1088) | iv(12) | tag(16) | ciphertext
export function seal(recipientEncPubHex, recipientKemPubHex, plaintext) {
  const peer = pubFromRaw(recipientEncPubHex, 'x25519');
  const eph = generateKeyPairSync('x25519');
  const ssEcdh = diffieHellman({ privateKey: eph.privateKey, publicKey: peer });
  const [kemCt, ssKem] = encapsulate(new Uint8Array(Buffer.from(recipientKemPubHex, 'hex')));
  const salt = sha256(Buffer.from(recipientKemPubHex, 'hex'));
  const key = Buffer.from(hkdfSync('sha256',
    Buffer.concat([ssEcdh, Buffer.from(ssKem)]), salt, Buffer.from('agi-mail-v2-hybrid'), 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(typeof plaintext === 'string' ? Buffer.from(plaintext) : plaintext), c.final()]);
  return Buffer.concat([rawPub(eph.publicKey), Buffer.from(kemCt), iv, c.getAuthTag(), ct]);
}

export function open(encPrivKeyObject, kemDk, envelope) {
  const buf = Buffer.isBuffer(envelope) ? envelope : Buffer.from(envelope, 'base64');
  const ephPub = pubFromRaw(buf.subarray(0, 32).toString('hex'), 'x25519');
  const kemCt = buf.subarray(32, 32 + KEM_CT_LEN);
  const ssEcdh = diffieHellman({ privateKey: encPrivKeyObject, publicKey: ephPub });
  const ssKem = decapsulate(kemDk, new Uint8Array(kemCt));
  const salt = sha256(Buffer.from(kemEkHex(kemDk), 'hex'));
  const key = Buffer.from(hkdfSync('sha256',
    Buffer.concat([ssEcdh, Buffer.from(ssKem)]), salt, Buffer.from('agi-mail-v2-hybrid'), 32));
  const iv = buf.subarray(32 + KEM_CT_LEN, 44 + KEM_CT_LEN);
  const tag = buf.subarray(44 + KEM_CT_LEN, 60 + KEM_CT_LEN);
  const ct = buf.subarray(60 + KEM_CT_LEN);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
