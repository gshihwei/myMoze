// 帳小簿 — 純 Web Crypto 實作的 Web Push（RFC 8292 VAPID + RFC 8291 aes128gcm 加密）.
// Zero external dependencies; works identically in Deno (Supabase Edge Functions) and Node 22+.

import { b64urlDecode, b64urlEncode } from './logic.js';

const enc = s => new TextEncoder().encode(String(s ?? ''));

function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, dataBytes));
}

export function vapidJwkFromRaw(publicKeyB64u, privateKeyB64u) {
  const pub = b64urlDecode(publicKeyB64u);
  const priv = b64urlDecode(privateKeyB64u);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY 格式錯誤（需為 65 bytes P-256 公鑰）');
  if (priv.length !== 32) throw new Error('VAPID_PRIVATE_KEY 格式錯誤（需為 32 bytes P-256 私鑰）');
  return {
    kty: 'EC',
    crv: 'P-256',
    x: b64urlEncode(pub.slice(1, 33)),
    y: b64urlEncode(pub.slice(33, 65)),
    d: b64urlEncode(priv),
    ext: true,
  };
}

export async function signVapidJwt({ endpoint, subject, publicKey, privateKey, now = Math.floor(Date.now() / 1000) }) {
  const aud = new URL(endpoint).origin;
  const header = b64urlEncode(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64urlEncode(enc(JSON.stringify({ aud, exp: now + 12 * 3600, sub: subject })));
  const signingInput = `${header}.${payload}`;
  const jwk = vapidJwkFromRaw(publicKey, privateKey);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(signingInput)));
  return `${signingInput}.${b64urlEncode(sig)}`;
}

// RFC 8291 (aes128gcm) content encryption.
export async function encryptWebPushPayload(plaintext, p256dhB64u, authB64u, { salt, serverKeyPair } = {}) {
  const uaPublicBytes = b64urlDecode(p256dhB64u);
  const authSecret = b64urlDecode(authB64u);
  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 4) throw new Error('訂閱公鑰 p256dh 無效');
  if (authSecret.length !== 16) throw new Error('訂閱密鑰 auth 無效');

  const uaPublicKey = await crypto.subtle.importKey('raw', uaPublicBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const kp = serverKeyPair || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, kp.privateKey, 256));

  const randSalt = salt ? new Uint8Array(salt) : crypto.getRandomValues(new Uint8Array(16));

  // IKM = HKDF(salt = auth_secret, IKM = ecdh_secret, info = "WebPush: info\0" || ua_pub || as_pub, L = 32)
  const prkKey = await hmacSha256(authSecret, sharedSecret);
  const keyInfo = concatBytes(enc('WebPush: info\x00'), uaPublicBytes, asPublicBytes, new Uint8Array([1]));
  const ikm = await hmacSha256(prkKey, keyInfo);

  // CEK (16) and NONCE (12) from PRK = HKDF-Extract(salt, IKM)
  const prk = await hmacSha256(randSalt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(enc('Content-Encoding: aes128gcm\x00'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(enc('Content-Encoding: nonce\x00'), new Uint8Array([1])))).slice(0, 12);

  const plainBytes = typeof plaintext === 'string' ? enc(plaintext) : new Uint8Array(plaintext);
  const padded = concatBytes(plainBytes, new Uint8Array([2])); // final record delimiter 0x02

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, padded));

  // RFC 8188 header: salt(16) || rs(4, BE=4096) || idlen(1=65) || as_public(65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(randSalt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

export async function sendWebPush(subscription, payloadObj, vapid, fetchImpl = fetch) {
  const endpoint = String(subscription?.endpoint || '');
  if (!/^https:\/\//.test(endpoint)) return { ok: false, status: 0, gone: false, error: '無效的推播端點' };
  const jwt = await signVapidJwt({
    endpoint,
    subject: vapid.subject || 'mailto:noreply@example.com',
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
  });
  const body = await encryptWebPushPayload(JSON.stringify(payloadObj), subscription.p256dh, subscription.auth);
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: '86400',
      Urgency: 'high',
    },
    body,
  });
  return {
    ok: res.ok,
    status: res.status,
    gone: res.status === 404 || res.status === 410,
    error: res.ok ? '' : `HTTP ${res.status}`,
  };
}
