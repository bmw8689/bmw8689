// Core cryptography for AGI-MAIL.
// Identity: Ed25519 (sign). Transport envelope: ECIES over X25519 + AES-256-GCM.
// No human-readable mnemonics are ever shown: keys are raw high-entropy DER.
import {
  generateKeyPairSync, createPublicKey, createPrivateKey,
  diffieHellman, randomBytes, createHash,
  createCipheriv, createDecipheriv,
  sign as edSign, verify as edVerify, hkdfSync,
} from 'node:crypto';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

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
export function pubToB64(keyObject) {
  return keyObject.export({ type: 'spki', format: 'der' }).toString('base64');
}
export function pubFromB64(b64) {
  return createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}

export function sha256(...bufs) {
  const h = createHash('sha256');
  for (const b of bufs) h.update(typeof b === 'string' ? Buffer.from(b) : b);
  return h.digest();
}

export function nodeId(identityPubHex) {
  return sha256('agi-mail/node:' + identityPubHex).toString('hex');
}

export function newIdentity() {
  const id = generateKeyPairSync('ed25519');
  const enc = generateKeyPairSync('x25519');
  return {
    signPriv: id.privateKey,
    signPub: id.publicKey,
    encPriv: enc.privateKey,
    encPub: enc.publicKey,
    pub: rawPub(id.publicKey).toString('hex'),   // identity public key (hex)
    encPubHex: rawPub(enc.publicKey).toString('hex'),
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

// ECIES seal: ephemeral X25519 -> HKDF-SHA256 -> AES-256-GCM.
// Output layout: eph_pub(32) | iv(12) | tag(16) | ciphertext
export function seal(recipientEncPubHex, plaintext) {
  const peer = pubFromRaw(recipientEncPubHex, 'x25519');
  const eph = generateKeyPairSync('x25519');
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: peer });
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from('agi-mail-v1-seal'), 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(typeof plaintext === 'string' ? Buffer.from(plaintext) : plaintext), c.final()]);
  return Buffer.concat([rawPub(eph.publicKey), iv, c.getAuthTag(), ct]);
}

export function open(encPrivKeyObject, envelope) {
  const buf = Buffer.isBuffer(envelope) ? envelope : Buffer.from(envelope, 'base64');
  const ephPub = pubFromRaw(buf.subarray(0, 32).toString('hex'), 'x25519');
  const shared = diffieHellman({ privateKey: encPrivKeyObject, publicKey: ephPub });
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from('agi-mail-v1-seal'), 32));
  const iv = buf.subarray(32, 44);
  const tag = buf.subarray(44, 60);
  const ct = buf.subarray(60);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
