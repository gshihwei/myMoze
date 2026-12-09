#!/usr/bin/env node
// 產生 Web Push (RFC 8292) 專用的 P-256 VAPID 公私鑰，無須安裝任何外部套件。
// 用法：node tools/gen-vapid-keys.mjs
import { b64urlDecode, b64urlEncode } from '../supabase/functions/reimburse/logic.js';

async function main() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const x = b64urlDecode(jwk.x);
  const y = b64urlDecode(jwk.y);
  const d = b64urlDecode(jwk.d);
  const uncompressedPub = new Uint8Array(65);
  uncompressedPub[0] = 4;
  uncompressedPub.set(x, 1);
  uncompressedPub.set(y, 33);

  const pubKey = b64urlEncode(uncompressedPub);
  const privKey = b64urlEncode(d);

  console.log('已產生 Web Push VAPID 金鑰（請存進 Supabase Edge Function Secrets，切勿外洩私鑰）：\n');
  console.log(`VAPID_PUBLIC_KEY=${pubKey}`);
  console.log(`VAPID_PRIVATE_KEY=${privKey}`);
  console.log('\n可直接執行的 Supabase CLI 指令：');
  console.log(`supabase secrets set VAPID_PUBLIC_KEY="${pubKey}" VAPID_PRIVATE_KEY="${privKey}"`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
