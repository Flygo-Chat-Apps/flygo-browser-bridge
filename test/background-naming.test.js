// bun test: service worker với `chrome` giả. Kiểm: cài mới không mở trang đặt tên, nối daemon ngay với tên tự đặt,
// đổi tên ở popup, quay về tên tự đặt, và giữ tên người dùng từ bản cũ.
import { afterEach, expect, test } from 'bun:test';

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
let seq = 0;
const timers = [];

function fakeEnv({ stored = {}, email = '', granted = false } = {}) {
  const store = { ...stored };
  const opened = [];
  const sockets = [];
  const ev = () => { const ls = []; return { addListener: (f) => ls.push(f), removeListener() {}, ls }; };
  const onMessage = ev(), onInstalled = ev();
  const any = () => new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : any()), apply: () => Promise.resolve(undefined) });
  const chrome = new Proxy({
    runtime: { id: 'ext', getManifest: () => ({ version: '0.13.0' }), onMessage, onInstalled, onStartup: ev(), sendMessage: async () => {}, getURL: (p) => `chrome-extension://ext/${p}`, connect: () => ({ onMessage: ev(), onDisconnect: ev(), postMessage() {} }) },
    storage: { local: { get: async () => ({ ...store }), set: async (o) => Object.assign(store, o) } },
    identity: { getProfileUserInfo: async () => ({ email, id: '' }), getRedirectURL: () => '' },
    permissions: { contains: async () => granted },
    windows: { create: async (o) => { opened.push(o.url); } },
    tabs: new Proxy({ create: async (o) => { opened.push(o.url); } }, { get: (t, k) => t[k] ?? any() }),
  }, { get: (t, k) => t[k] ?? any() });
  globalThis.chrome = chrome;
  // IndexedDB tối giản trong bộ nhớ (bridgeauth.js: cặp khoá; secrets.js: khoá vault; net.js: log). Đủ cho get/put + tx.oncomplete.
  globalThis.indexedDB = (() => {
    const dbs = {};
    const fire = (r, result) => queueMicrotask(() => { r.result = result; r.onsuccess && r.onsuccess({ target: r }); });
    return { open: (name) => {
      const stores = (dbs[name] ||= {});
      const r = {};
      queueMicrotask(() => {
        const db = {
          createObjectStore: (n) => { stores[n] ||= new Map(); return { createIndex: () => {} }; },
          transaction: (names) => {
            const store = (stores[Array.isArray(names) ? names[0] : names] ||= new Map());
            const tx = { objectStore: () => ({
              get: (k) => { const rr = {}; fire(rr, store.get(k)); return rr; },
              put: (v, k) => { store.set(k, v); const rr = {}; fire(rr, undefined); return rr; },
              delete: (k) => { store.delete(k); const rr = {}; fire(rr, undefined); return rr; },
            }) };
            queueMicrotask(() => { tx.oncomplete && tx.oncomplete(); });
            return tx;
          },
          close() {},
        };
        r.result = db;
        r.onupgradeneeded && r.onupgradeneeded({ target: r });
        r.onsuccess && r.onsuccess({ target: r });
      });
      return r;
    } };
  })();
  globalThis.navigator = { userAgentData: { platform: 'macOS', brands: [{ brand: 'Google Chrome', version: '131' }], getHighEntropyValues: async () => ({ fullVersionList: [{ brand: 'Google Chrome', version: '131.0.1' }] }) }, platform: 'MacIntel' };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/bridge/hello')) return new Response(JSON.stringify({ ok: true, daemon: true, name: 'macmini', ws_url: 'ws://127.0.0.1:47809/ws' }));
    throw new Error('offline');
  };
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor(url) { this.url = url; this.sent = []; this.readyState = 0; sockets.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.readyState = 3; }
  };
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => { const t = realSet(f, ms > 1000 ? 1e9 : ms, ...a); timers.push(t); return t; };
  globalThis.__restore = () => { globalThis.setTimeout = realSet; };
  const ask = (msg) => new Promise((ok) => { for (const f of onMessage.ls) f(msg, { id: 'ext' }, ok); });
  return { store, opened, sockets, ask, install: () => onInstalled.ls.forEach((f) => f({ reason: 'install' })) };
}

async function boot(opts) {
  const env = fakeEnv(opts);
  await import(`../background.js?t=${++seq}`);
  env.install();
  await flush();
  return env;
}
afterEach(() => { for (const t of timers.splice(0)) clearTimeout(t); globalThis.__restore?.(); });
const hello = (env) => env.sockets.at(-1)?.sent.find((m) => m.t === 'hello');

test('cài mới: không mở trang đặt tên, tự đặt "Chrome · macOS" và nối daemon ngay', async () => {
  const env = await boot();
  expect(env.opened).toEqual([]);
  expect(env.store.name).toBe('Chrome · macOS');
  expect(env.store.nameSource).toBe('auto');
  expect(hello(env)?.client.name).toBe('Chrome · macOS');
  const s = await env.ask({ type: 'get' });
  expect(s).toMatchObject({ name: 'Chrome · macOS', nameSource: 'auto' });
});

test('có email Chrome (đã cho quyền) thì dùng email làm tên', async () => {
  const env = await boot({ email: 'nv@dnd-global.com', granted: true });
  expect(env.store.name).toBe('nv@dnd-global.com');
  expect(hello(env)?.client.name).toBe('nv@dnd-global.com');
});

test('chưa cho quyền email thì không dùng email', async () => {
  const env = await boot({ email: 'nv@dnd-global.com', granted: false });
  expect(env.store.name).toBe('Chrome · macOS');
});

test('đổi tên ở popup, rồi xoá trống để quay về tên tự đặt; báo máy chủ mỗi lần', async () => {
  const env = await boot();
  const ws = env.sockets.at(-1);
  let s = await env.ask({ type: 'rename', name: 'Chrome công việc' });
  expect(s).toMatchObject({ name: 'Chrome công việc', nameSource: 'user' });
  expect(ws.sent.filter((m) => m.t === 'rename').map((m) => m.name)).toEqual(['Chrome công việc']);
  s = await env.ask({ type: 'rename', name: '' });
  expect(s).toMatchObject({ name: 'Chrome · macOS', nameSource: 'auto' });
  expect(ws.sent.filter((m) => m.t === 'rename').map((m) => m.name)).toEqual(['Chrome công việc', 'Chrome · macOS']);
});

test('bản cũ đã đặt tên: giữ nguyên, không đè bằng email', async () => {
  const env = await boot({ stored: { name: 'Edge ở nhà', named: true }, email: 'a@b.vn', granted: true });
  expect(env.store.name).toBe('Edge ở nhà');
  expect(env.store.nameSource).toBe('user');
  expect(hello(env)?.client.name).toBe('Edge ở nhà');
});

test('bản cũ chưa đặt tên (tên máy chủ tự gán): chuyển sang tên tự đặt', async () => {
  const env = await boot({ stored: { name: 'Chrome 131', named: false } });
  expect(env.store.name).toBe('Chrome · macOS');
});

test('tên đổi từ phía Flygo (agent/quản trị) được giữ, không bị tự đặt đè', async () => {
  const env = await boot({ email: 'a@b.vn', granted: true });
  const ws = env.sockets.at(-1);
  ws.onmessage({ data: JSON.stringify({ t: 'renamed', name: 'Máy Ba', slug: 'may-ba' }) });
  await flush();
  expect(env.store).toMatchObject({ name: 'Máy Ba', nameSource: 'user' });
  await env.ask({ type: 'refresh_name' });
  expect(env.store.name).toBe('Máy Ba');
});

test('welcome.orgs: popup liệt kê tổ chức daemon phục vụ; {t:"org"} đánh dấu đang dùng; {t:"orgs"} cập nhật', async () => {
  const env = await boot();
  const ws = env.sockets.at(-1);
  ws.onmessage({ data: JSON.stringify({ t: 'welcome', client: { id: 'b1', name: 'Chrome · macOS', slug: 'chrome-macos' },
    orgs: [{ id: 'flygo.vn', name: 'Flygo', host: 'https://chat.flygo.vn', owner: 'Ba' },
           { id: 'dnd-global.com', name: 'DND', host: 'https://chat.dnd-global.com', owner: 'Ba' }], rtc: null }) });
  await flush();
  let s = await env.ask({ type: 'get' });
  expect(s.orgs.map((o) => o.id)).toEqual(['flygo.vn', 'dnd-global.com']);
  expect(s.orgs.every((o) => o.current === false)).toBe(true);
  // daemon báo org đang dùng
  ws.onmessage({ data: JSON.stringify({ t: 'org', org: 'flygo.vn', name: 'Flygo' }) });
  await flush();
  s = await env.ask({ type: 'get' });
  expect(s.orgs.find((o) => o.id === 'flygo.vn').current).toBe(true);
  // push danh sách org mới
  ws.onmessage({ data: JSON.stringify({ t: 'orgs', orgs: [{ id: 'flygo.vn', name: 'Flygo', host: 'https://chat.flygo.vn', owner: 'Ba' }] }) });
  await flush();
  s = await env.ask({ type: 'get' });
  expect(s.orgs.map((o) => o.id)).toEqual(['flygo.vn']);
});

test('chỉ nối daemon local: quên máy chủ ngoài còn sót từ bản cũ', async () => {
  const env = await boot({ stored: { servers: { 'https://chat.flygo.vn': { ws_url: 'wss://chat.flygo.vn/__apps/gateway/ws', user: 'Ba' } },
    pairings: { 'https://chat.flygo.vn': { token: 'x', slug: 's' } } } });
  await flush();
  const s = await env.ask({ type: 'get' });
  // không còn khái niệm servers ngoài trong snapshot; chỉ có daemon
  expect(s.daemon).toBeTruthy();
  expect(env.store.servers['https://chat.flygo.vn']).toBeUndefined();
  // chỉ mở socket tới daemon loopback
  expect(env.sockets.every((w) => String(w.url).includes('127.0.0.1:47809'))).toBe(true);
});

// ---- H1: bắt tay xác thực hai chiều phía extension ----
import { daemonFp as fpOf } from '../bridgeauth.js';
const tsubtle = globalThis.crypto.subtle;
const tb64u = { enc: (b) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('base64url'), dec: (s) => new Uint8Array(Buffer.from(s, 'base64url')) };
const tAuthMsg = (role, cnonce, dnonce) => `flygo-bridge/1|${role}|${cnonce}|${dnonce}`;
async function makeDaemonKey() {
  const kp = await tsubtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = tb64u.enc(await tsubtle.exportKey('spki', kp.publicKey));
  const sign = async (t) => tb64u.enc(await tsubtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(t)));
  return { pub, sign };
}
const helloOf = (ws) => ws.sent.find((m) => m.t === 'hello');

test('H1: hello mang ext_pub + cnonce (không chỉ bearer)', async () => {
  const env = await boot();
  const h = helloOf(env.sockets.at(-1));
  expect(typeof h.ext_pub).toBe('string');
  expect(h.ext_pub.length).toBeGreaterThan(40);
  expect(String(h.cnonce || '').length).toBeGreaterThanOrEqual(16);
  expect(typeof h.token).toBe('string');   // vẫn gửi token (id + tương thích daemon cũ)
});

test('H1: auth_challenge lần đầu → tự ghim (TOFU) + KÝ ĐÁP, chữ ký verify được bằng ext_pub', async () => {
  const env = await boot();
  const d = await makeDaemonKey();
  const ws = env.sockets.at(-1);
  const cnonce = helloOf(ws).cnonce, extPub = helloOf(ws).ext_pub;
  const dnonce = tb64u.enc(crypto.getRandomValues(new Uint8Array(18)));
  ws.onmessage({ data: JSON.stringify({ t: 'auth_challenge', dpub: d.pub, dnonce, sig: await d.sign(tAuthMsg('daemon', cnonce, dnonce)) }) });
  await flush();
  const auth = ws.sent.find((m) => m.t === 'auth');
  expect(auth).toBeTruthy();
  const extKey = await tsubtle.importKey('spki', tb64u.dec(extPub), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  expect(await tsubtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, extKey, tb64u.dec(auth.sig), new TextEncoder().encode(tAuthMsg('ext', cnonce, dnonce)))).toBe(true);
  expect(env.store.daemonPub).toBe(d.pub);   // đã tự ghim
});

test('H1: khoá daemon ĐỔI → không tự đáp, chờ Sếp duyệt; duyệt xong ghim khoá mới', async () => {
  const d1 = await makeDaemonKey();
  const env = await boot({ stored: { daemonPub: d1.pub, daemonApproved: true } });
  const d2 = await makeDaemonKey();   // khoá khác hẳn
  const ws = env.sockets.at(-1);
  const cnonce = helloOf(ws).cnonce, dnonce = tb64u.enc(crypto.getRandomValues(new Uint8Array(18)));
  ws.onmessage({ data: JSON.stringify({ t: 'auth_challenge', dpub: d2.pub, dnonce, sig: await d2.sign(tAuthMsg('daemon', cnonce, dnonce)) }) });
  await flush();
  expect(ws.sent.find((m) => m.t === 'auth')).toBeUndefined();   // KHÔNG đáp khoá lạ
  const s = await env.ask({ type: 'get' });
  expect(s.daemonPending).toBeTruthy();
  expect(s.daemonPending.changed).toBe(true);
  await env.ask({ type: 'approve_daemon' });
  await flush();
  expect(env.store.daemonPub).toBe(d2.pub);   // ghim khoá mới sau khi Sếp duyệt
});

test('H1: chữ ký daemon sai → ngắt, không đáp, không chờ duyệt', async () => {
  const env = await boot();
  const d = await makeDaemonKey();
  const ws = env.sockets.at(-1);
  const cnonce = helloOf(ws).cnonce, dnonce = tb64u.enc(crypto.getRandomValues(new Uint8Array(18)));
  ws.onmessage({ data: JSON.stringify({ t: 'auth_challenge', dpub: d.pub, dnonce, sig: tb64u.enc(crypto.getRandomValues(new Uint8Array(64))) }) });
  await flush();
  expect(ws.sent.find((m) => m.t === 'auth')).toBeUndefined();
  const s = await env.ask({ type: 'get' });
  expect(s.daemonPending).toBeNull();
  expect(String(s.lastError || '')).toContain('chữ ký sai');
});
