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
  globalThis.indexedDB = { open: () => { const r = {}; return r; } };   // net.js: kho log mạng, không dùng ở đây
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
