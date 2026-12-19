// H1: cặp khoá ECDSA P-256 của extension (private non-extractable, giữ trong IndexedDB) để xác thực với daemon bằng thách-đáp,
// thay cho khoá bearer tĩnh. Cũng xác minh chữ ký daemon và tính vân tay khoá daemon (để hiện ở popup khi ghim lần đầu).
// Chữ ký Web Crypto ECDSA = raw r||s (IEEE P-1363), khớp node crypto dsaEncoding:'ieee-p1363' phía daemon (bridge.ts).
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};
const te = (s) => new TextEncoder().encode(s);

function idb() {
  return new Promise((ok, bad) => {
    const r = indexedDB.open('flygo-bridge', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}
let kpP = null;
function keyPair() {
  kpP ||= (async () => {
    const db = await idb();
    const get = () => new Promise((ok, bad) => { const q = db.transaction('keys').objectStore('keys').get('bridge-id'); q.onsuccess = () => ok(q.result); q.onerror = () => bad(q.error); });
    let k = await get();
    if (!k) {
      // Public key luôn exportable dù cờ false (chỉ private non-extractable), nên vẫn lấy được SPKI gửi daemon.
      k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      await new Promise((ok, bad) => { const tx = db.transaction('keys', 'readwrite'); tx.objectStore('keys').put(k, 'bridge-id'); tx.oncomplete = ok; tx.onerror = () => bad(tx.error); });
    }
    return k;
  })().catch((e) => { kpP = null; throw e; });
  return kpP;
}

/** Khoá công khai của extension (SPKI der, base64url) — gửi trong hello. */
export async function bridgePub() { return b64u.enc(await crypto.subtle.exportKey('spki', (await keyPair()).publicKey)); }
/** Ký một chuỗi bằng khoá riêng của extension (base64url, raw r||s). */
export async function bridgeSign(text) { return b64u.enc(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (await keyPair()).privateKey, te(text))); }
/** Verify chữ ký daemon trên chuỗi, theo khoá công khai daemon (SPKI der base64url). */
export async function verifyDaemon(dpubB64u, text, sigB64u) {
  try {
    const pub = await crypto.subtle.importKey('spki', b64u.dec(dpubB64u), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.dec(sigB64u), te(text));
  } catch { return false; }
}
/** Vân tay khoá daemon = base32(sha256(spki))[:16] — GIỐNG deviceIdOfSpki phía daemon; hiện ở popup để Sếp đối chiếu. */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export async function daemonFp(dpubB64u) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', b64u.dec(dpubB64u)));
  let bits = ''; for (const b of h) bits += b.toString(2).padStart(8, '0');
  let id = ''; for (let i = 0; i < 80; i += 5) id += B32[parseInt(bits.slice(i, i + 5), 2)];
  return id;
}
export function randomNonce() {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const authMsg = (role, cnonce, dnonce) => `flygo-bridge/1|${role}|${cnonce}|${dnonce}`;
