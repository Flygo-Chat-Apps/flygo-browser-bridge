// Flygo Browser Bridge: service worker.
// Exposes this browser to the user's own Flygo AI agents through the LOCAL Flygo daemon on this machine, and ONLY that.
// It never connects out to the internet: it discovers the daemon on loopback (GET http://127.0.0.1:47809/bridge/hello) and
// opens a WebSocket to ws://127.0.0.1:47809/ws. The extension runs chrome.debugger / chrome.tabs calls for a CDP relay
// (capability "cdp"; Playwright runs inside the daemon) and streams the events back; it also declares and runs the tools it
// owns (network log / rules / download / uploads / secrets). The daemon decides which agent may drive this browser (the
// machine's owner, by that person's v3 permissions) and tells the popup which organizations it serves (welcome.orgs). No
// person identity leaves the browser; the first hello token (a stable per-profile key) is pinned TOFU by the daemon.
import { Net, ensureOffscreen } from './net.js';
import { DECLARED_TOOLS, NET_OPS } from './tools.js';
import { upload } from './uploads.js';
import { chromeEmail, flygoUserName, migrateSource, resolveName, userRename } from './naming.js';
import { learnPasswords, learnVault, pendingList, scrub, secretCancel, secretFill, secretRequest, vaultDelete, vaultFill, vaultList, vaultOffers } from './secrets.js';
import { authMsg, bridgePub, bridgeSign, daemonFp, randomNonce, verifyDaemon } from './bridgeauth.js';

const VERSION = chrome.runtime.getManifest().version;
const PING_MS = 20_000;
const DC_PART = 60_000;  // WebRTC messages are capped near 256 KB of UTF-8
const PART = 200_000;

// ------------------------------------------------------------------ state
const st = {
  extId: null,          // random id of this browser profile (stable)
  name: '',             // display name: tự đặt (naming.js) hoặc người dùng gõ ở popup
  nameSource: 'auto',   // 'auto' | 'user'
  pairings: {},         // server url -> {browser_id, token, name, slug}
  servers: {},          // server url -> {ws_url, user}: servers this browser connects to
  blocked: {},          // server url -> true: removed / signed out, don't pair again by itself until the user asks
  disabled: false,      // user pressed "Disconnect"
  daemonPub: '',        // H1: khoá công khai daemon đã ghim (TOFU, Sếp duyệt ở popup); rỗng = chưa ghim
  daemonApproved: false,// Sếp đã bấm "Tin daemon này"
  tabConsent: false,    // H1: cho agent dùng tab Sếp đang mở sẵn (tab agent tự tạo thì luôn được); mặc định tắt (an toàn)
};
// live.daemonPending: {pub, fp, changed} khoá daemon chờ Sếp duyệt. live.deniedPub: khoá vừa bị từ chối (không hỏi lại phiên này).
// live.consentPending: {tabId, url, title} tab Sếp đang mở mà agent muốn dùng, chờ cho phép.
const live = { control: {}, lastError: null, update: null, notice: null, orgs: [], curOrg: null, daemonPending: null, deniedPub: '', consentPending: null, uploadRoots: [] };
const consented = new Set();   // H1: tab Sếp đã cho phép agent dùng trong phiên service-worker này (tab agent tự tạo không cần)
const conns = new Map();      // server url -> {ws, state, rtt, pingAt, pingTimer, error, since}
const activity = new Map();   // server url -> last time an agent used this browser through it (popup "last activity")
const attached = new Set();   // tab ids with the debugger attached (any server)
const tabOwner = new Map();   // tab id -> server url whose agent controls it
const attaching = new Map();  // tab id -> pending chrome.debugger.attach
let creatingFor = null;       // server creating a tab right now (its onCreated is not a user tab)
const agentTabs = new Set();  // tabs created by an agent
const lastTab = new Map();    // server -> tab its agent used last (popup "Xem agent", browser_tab_show)
let groupId = null;
let tickTimer = null;
let partSeq = 0;
const parts = new Map();

const loaded = (async () => {
  const s = await chrome.storage.local.get(['extId', 'name', 'pairings', 'servers', 'blocked', 'direct', 'disabled', 'daemonKey', 'named', 'nameSource', 'daemonPub', 'daemonApproved', 'tabConsent']);
  st.extId = s.extId || randomId();
  st.name = s.name || '';
  st.pairings = s.pairings || {};
  st.servers = s.servers || {};
  st.blocked = s.blocked || {};
  if (s.direct?.server && !st.servers[s.direct.server]) st.servers[s.direct.server] = { ws_url: s.direct.ws_url, user: s.direct.user || null }; // bản 0.3
  st.disabled = !!s.disabled;
  st.daemonPub = s.daemonPub || '';
  st.daemonApproved = !!s.daemonApproved;
  st.tabConsent = !!s.tabConsent;
  st.daemonKey = s.daemonKey || (randomId() + randomId());   // khoá bắt tay với daemon cùng máy (TOFU): sinh một lần, giữ luôn
  st.nameSource = migrateSource(s);                            // bản cũ: đã bấm Lưu ở trang đặt tên = tên người dùng
  const toSet = {};
  if (!s.extId) toSet.extId = st.extId;
  if (!s.daemonKey) toSet.daemonKey = st.daemonKey;
  if (s.nameSource !== st.nameSource) toSet.nameSource = st.nameSource;   // ghi nguồn tên một lần khi lên từ bản cũ
  if (Object.keys(toSet).length) await chrome.storage.local.set(toSet);
})();
const save = () => chrome.storage.local.set({ name: st.name, pairings: st.pairings, servers: st.servers, blocked: st.blocked, disabled: st.disabled, direct: null, daemonKey: st.daemonKey, nameSource: st.nameSource, daemonPub: st.daemonPub, daemonApproved: st.daemonApproved, tabConsent: st.tabConsent });

function randomId() {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function browserInfo() {
  const ua = navigator.userAgentData;
  let engine = 'Chrome', ver = '';
  try {
    const h = await ua?.getHighEntropyValues(['fullVersionList', 'platformVersion']);
    const list = h?.fullVersionList ?? ua?.brands ?? [];
    const edge = list.find((b) => /Edge/i.test(b.brand));
    const chrome = list.find((b) => /Google Chrome|Chromium/i.test(b.brand));
    const pick = edge ?? chrome;
    if (pick) { engine = /Edge/i.test(pick.brand) ? 'Edge' : /Chromium/i.test(pick.brand) ? 'Chromium' : 'Chrome'; ver = String(pick.version).split('.')[0]; }
  } catch {}
  return { name: st.name || undefined, engine: `${engine}${ver ? ' ' + ver : ''}`, os: ua?.platform || navigator.platform || '' };
}

// Tên tự đặt (email Chrome → người dùng Flygo → "Chrome · macOS"); tên người dùng gõ thì giữ. Đổi thì báo các máy chủ đang nối.
async function nameSignals() {
  const bi = await browserInfo();
  return { email: await chromeEmail(), flygoUser: flygoUserName(st.servers), engine: bi.engine, os: bi.os };
}
async function refreshName() {
  const r = resolveName({ name: st.name, source: st.nameSource }, await nameSignals());
  if (!r.changed) return false;
  st.name = r.name; st.nameSource = r.source;
  await save();
  for (const c of openConns()) sendTo(c, { t: 'rename', name: st.name });
  return true;
}

// ------------------------------------------------------------------ net (logs + rules, run here; shared by all servers)
const net = new Net({
  debuggerSend: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
  attachedTabs: () => [...attached],
});

// ------------------------------------------------------------------ framing
// Everything goes over the direct WebRTC channel when it is open (c.dc), else over the WebSocket.
function sendTo(c, obj) {
  if (c?.dc && rtcPort) {
    const id = c.server;
    return frame(obj, DC_PART, (s) => rtcPort.postMessage({ op: 'send', id, s }));
  }
  sendWs(c, obj);
}
/** WebSocket only (WebRTC handshake, keep-alive). */
function sendWs(c, obj) {
  const ws = c?.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  frame(obj, PART, (s) => ws.send(s));
}
function frame(obj, part, out) {
  const s = scrub(JSON.stringify(obj)); // never let a password leave the browser (see secrets.js)
  if (s.length <= part) return out(s);
  const k = `e${++partSeq}`, n = Math.ceil(s.length / part);
  for (let i = 0; i < n; i++) out(JSON.stringify({ t: 'part', k, i, n, d: s.slice(i * part, (i + 1) * part) }));
}
const sendAll = (obj) => { for (const c of conns.values()) sendTo(c, obj); };
function joinPart(m, server) {
  if (m?.t !== 'part') return m;
  const key = `${server} ${m.k}`;
  let p = parts.get(key);
  if (!p) parts.set(key, (p = { n: m.n, got: 0, d: [] }));
  if (p.d[m.i] === undefined) { p.d[m.i] = m.d; p.got++; }
  if (p.got < p.n) return null;
  parts.delete(key);
  return JSON.parse(p.d.join(''));
}

// ------------------------------------------------------------------ RPC from a server's relay
async function addToGroup(tabId) {
  try {
    if (groupId !== null) { try { await chrome.tabGroups.get(groupId); } catch { groupId = null; } }
    groupId = await chrome.tabs.group({ tabIds: [tabId], ...(groupId !== null ? { groupId } : {}) });
    await chrome.tabGroups.update(groupId, { title: 'Flygo AI', color: 'blue' });
  } catch {}
}

const secretLock = new Map();   // M2: tabId -> thời điểm hết khoá đọc (chặn Runtime.evaluate/DOM.* một lúc ngay sau khi điền mật khẩu)
const secretDeps = {
  tabsOf: (server) => [...tabOwner].filter(([, o]) => o === server).map(([t]) => t),
  attached: (tabId) => attached.has(tabId),
  changed: () => render(),
  uploadRoots: () => live.uploadRoots,                              // P3: gốc tuyệt đối daemon cho phép đính tệp
  lockTab: (tabId) => { if (tabId !== undefined) secretLock.set(tabId, Date.now() + 4000); },   // M2
};

/** Bring the tab an agent of this server used last (else any of its tabs) to the front. */
async function showAgentTab(server) {
  let id = server ? lastTab.get(server) : [...lastTab.values()].at(-1);
  const alive = async (t) => t !== undefined && !!(await chrome.tabs.get(t).catch(() => null));
  if (!(await alive(id))) id = [...tabOwner].find(([, o]) => !server || o === server)?.[0];
  if (!(await alive(id))) id = [...agentTabs].at(-1);
  if (!(await alive(id))) return null;
  const tab = await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return id;
}

async function rpc(server, method, params) {
  switch (method) {
    case 'chrome.debugger.attach': {
      const [target, ver] = params;
      const owner = tabOwner.get(target.tabId);
      if ((attached.has(target.tabId) || attaching.has(target.tabId)) && owner && owner !== server) throw new Error('Tab đang được agent của máy chủ khác điều khiển');
      // H1: tab Sếp đang mở sẵn (không phải tab agent tự tạo) cần Sếp cho phép trước lần điều khiển đầu. Mặc định bật (an toàn).
      if (!agentTabs.has(target.tabId) && !st.tabConsent && !consented.has(target.tabId)) {
        const tab = await chrome.tabs.get(target.tabId).catch(() => null);
        live.consentPending = { tabId: target.tabId, url: tab?.url || '', title: tab?.title || '', server };
        blinkBadge(); render();
        throw new Error('Cần Sếp cho phép agent dùng tab đang mở này: mở popup Flygo Browser Bridge rồi bấm "Cho phép", sau đó thử lại.');
      }
      tabOwner.set(target.tabId, server);
      // One attach per tab even when Playwright asks twice at once (auto-attach + new target).
      if (!attached.has(target.tabId)) {
        let p = attaching.get(target.tabId);
        if (!p) {
          p = chrome.debugger.attach(target, ver || '1.3').finally(() => attaching.delete(target.tabId));
          attaching.set(target.tabId, p);
        }
        await p;
      }
      attached.add(target.tabId);
      tabOwner.set(target.tabId, server);
      await net.onAttach(target.tabId);
      void learnVault().catch(() => {});
      if (live.control[server]) void overlay(target.tabId, true, controlLabel(server));
      refreshBadge();
      return {};
    }
    case 'chrome.debugger.detach': {
      const [target] = params;
      if (tabOwner.get(target.tabId) !== server) return {};
      await chrome.debugger.detach(target).catch(() => {});
      attached.delete(target.tabId); tabOwner.delete(target.tabId);
      refreshBadge();
      return {};
    }
    case 'chrome.debugger.sendCommand': {
      const [target, m, p] = params;
      if (tabOwner.get(target.tabId) !== server) throw new Error('Tab không thuộc phiên điều khiển này');
      // M2: ngay sau khi điền mật khẩu, chặn các lệnh đọc nội dung trang vài giây (giảm cơ hội agent đọc ngược giá trị vừa điền).
      const lockUntil = secretLock.get(target.tabId) || 0;
      if (lockUntil > Date.now()) { if (/^(Runtime\.(evaluate|callFunctionOn|getProperties)|DOM\.(getAttributes|getOuterHTML|getBoxModel|getContentQuads)|DOMSnapshot\.|Accessibility\.)/.test(m)) throw new Error('Vừa điền mật khẩu vào tab này — tạm khoá đọc trang vài giây (chống rò mật khẩu).'); }
      else if (lockUntil) secretLock.delete(target.tabId);
      lastTab.set(server, target.tabId);
      if (m === 'Input.dispatchMouseEvent' && !target.sessionId) void cursor(target.tabId, p);
      // Playwright's own Fetch interception is merged with our network rules (one debugger session per tab).
      if (!target.sessionId && (m === 'Fetch.enable' || m === 'Fetch.disable')) return net.pwFetch(target.tabId, m, p);
      const res = await chrome.debugger.sendCommand(target, m, p);
      // Results that read the page (snapshot, evaluate, DOM) may carry password-field values: learn them first so they get scrubbed.
      if (/^(Runtime|DOM|Accessibility)\./.test(m)) await learnPasswords(target.tabId, JSON.stringify(res ?? '').includes('textbox'));
      return res;
    }
    case 'chrome.tabs.create': {
      const [opts] = params;
      creatingFor = server;
      let tab;
      try { tab = await chrome.tabs.create({ url: opts?.url || 'about:blank', active: !!opts?.active }); } finally { creatingFor = null; }
      agentTabs.add(tab.id);
      tabOwner.set(tab.id, server);
      void addToGroup(tab.id);
      return tab;
    }
    case 'chrome.tabs.remove': {
      const [tabId] = params;
      if (tabOwner.has(tabId) && tabOwner.get(tabId) !== server) throw new Error('Tab không thuộc phiên điều khiển này');
      await chrome.tabs.remove(tabId).catch(() => {});
      return {};
    }
    case 'flygo.show': {
      const id = await showAgentTab(server);
      return id === null ? { ok: false, error: 'Agent chưa có tab nào' } : { ok: true, tab: id };
    }
    case 'flygo.tabs': {
      // Background mode: the agent's own tabs (made by an agent earlier, or in the "Flygo AI" group), never the user's tab in view.
      if (params?.agent_only) {
        const group = groupId !== null ? await chrome.tabGroups.get(groupId).catch(() => null) : null;
        const out = [];
        for (const t of await chrome.tabs.query({})) {
          if (t.id === undefined || !(agentTabs.has(t.id) || (group && t.groupId === group.id))) continue;
          const o = tabOwner.get(t.id);
          if (o && o !== server) continue;
          out.push({ id: t.id, url: t.url, title: t.title, active: !!t.active, used_by_agent: attached.has(t.id) });
        }
        return out;
      }
      // Tabs this server's agent may use: every debuggable tab not held by another server (active_only: the tab(s) the
      // user is looking at, attached when a session starts; others on demand with browser_tab_attach).
      const out = [];
      for (const t of await chrome.tabs.query(params?.active_only ? { active: true } : {})) {
        if (t.id === undefined || /^(chrome|edge|devtools|chrome-extension):/i.test(t.url || '')) continue;
        const o = tabOwner.get(t.id);
        if (o && o !== server && (attached.has(t.id) || attaching.has(t.id))) continue;
        out.push({ id: t.id, url: t.url, title: t.title, active: !!t.active, used_by_agent: attached.has(t.id) });
      }
      return out;
    }
    case 'tools/call': return await callDeclared(params?.name, params?.arguments || {});
    case 'flygo.secret_request': return await secretRequest(secretDeps, server, params);
    case 'flygo.secret_fill': return await secretFill(secretDeps, server, params);
    case 'flygo.upload': return await upload(secretDeps, server, params);
    case 'flygo.detachAll': await detachAll(server); return { ok: true };
    case 'flygo.fetch': return await fetchForAgent(params?.url, params?.max_bytes);
    default:
      if (method.startsWith('flygo.net.')) return await net.handle(method.slice('flygo.net.'.length), params || {});
      throw new Error(`unsupported: ${method}`);
  }
}

/** Declared tools (run here). Returns an MCP tool result. */
async function callDeclared(name, args) {
  const text = (o, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 1) }] });
  try {
    if (NET_OPS[name]) return text(await net.handle(NET_OPS[name], args));
    if (name === 'browser_download') {
      const r = await fetchForAgent(args.url, 50 * 1024 * 1024);
      const fname = String(args.name || r.name || 'download');
      return { content: [
        { type: 'text', text: JSON.stringify({ ok: true, name: fname, bytes: r.bytes, type: r.type, status: r.status }) },
        { type: 'resource', resource: { uri: `file:///${encodeURIComponent(fname)}`, name: fname, mimeType: r.type, blob: r.base64 } },
      ] };
    }
    return text(`unknown tool ${name}`, true);
  } catch (e) { return text(String(e?.message || e), true); }
}

/** Detach the debugger from the tabs of one server (or all). */
async function detachAll(server) {
  for (const tabId of [...attached]) {
    if (server && tabOwner.get(tabId) !== server) continue;
    void overlay(tabId, false);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    attached.delete(tabId); tabOwner.delete(tabId);
  }
  refreshBadge();
}

// P3: chặn địa chỉ nội bộ/loopback/link-local — agent bị tiêm không đọc được trang admin router / localhost bằng cookie của Sếp.
// (Chặn theo literal IP + tên; không giải DNS được ở đây nên tên trỏ về IP riêng vẫn lọt — daemon/mạng chặn thêm nếu cần.)
function isPrivateHost(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (/^(::1|::ffff:127\.|fe80:|fc|fd)/.test(h)) return true;                 // IPv6 loopback/link-local/ULA
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) { const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 0 || a === 10 || a === 169 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)) return true; }
  return false;
}
async function fetchForAgent(url, maxBytes = 50 * 1024 * 1024) {
  const u = new URL(String(url));
  if (!/^https?:$/.test(u.protocol)) throw new Error('only http(s) URLs');
  if (isPrivateHost(u.hostname)) throw new Error('không tải được địa chỉ nội bộ/loopback');
  const r = await fetch(u, { credentials: 'include' });
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`file too large (${buf.length} bytes)`);
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const cd = r.headers.get('content-disposition') || '';
  const name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1]) || (/filename="?([^";]+)"?/i.exec(cd)?.[1]) || u.pathname.split('/').pop() || 'download');
  return { base64: btoa(bin), bytes: buf.length, type: r.headers.get('content-type') || 'application/octet-stream', status: r.status, name };
}

// ------------------------------------------------------------------ chrome events -> the server owning the tab
const ownerConn = (tabId) => conns.get(tabOwner.get(tabId));
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !attached.has(source.tabId)) return;
  const c = ownerConn(source.tabId);
  if (method === 'Fetch.requestPaused' && !source.sessionId) {
    net.onPaused(source.tabId, params).then((handled) => { if (!handled) sendTo(c, { method: 'chrome.debugger.onEvent', params: [source, method, params] }); });
    return;
  }
  net.onCdpEvent(source.tabId, method, params);
  sendTo(c, { method: 'chrome.debugger.onEvent', params: [source, method, params] });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  const c = ownerConn(source.tabId);
  attached.delete(source.tabId); tabOwner.delete(source.tabId);
  refreshBadge();
  sendTo(c, { method: 'chrome.debugger.onDetach', params: [source, reason] });
  // The user pressed "Cancel" on Chrome's "is debugging this browser" bar: treat as Stop (every server).
  if (reason === 'canceled_by_user') { sendAll({ t: 'stop' }); void detachAll(); }
});
chrome.tabs.onCreated.addListener((tab) => {
  const owner = tab.openerTabId !== undefined && attached.has(tab.openerTabId) ? tabOwner.get(tab.openerTabId) : null;
  if (owner) { agentTabs.add(tab.id); tabOwner.set(tab.id, owner); void addToGroup(tab.id); sendTo(conns.get(owner), { method: 'chrome.tabs.onCreated', params: [tab] }); }
  // Created by an agent (chrome.tabs.create in progress): that server already knows it.
  else if (creatingFor) { tabOwner.set(tab.id, creatingFor); agentTabs.add(tab.id); }
  // Tabs the user opens are listed by browser_tabs_all; an agent takes one with browser_tab_attach.
});

// ------------------------------------------------------------------ "agent is controlling" effect in the page
// Glowing border + small label, pointer-events none and aria-hidden: doesn't block the agent or change what it reads.
function overlayFn(on, label) {
  const ID = '__flygo_bridge_overlay__';
  let host = document.getElementById(ID);
  if (!on) { host?.remove(); return; }
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .b{position:fixed;inset:0;border:3px solid #1a73e8;border-radius:6px;box-shadow:inset 0 0 18px rgba(26,115,232,.55);animation:p 1.6s ease-in-out infinite}
      .b.in{animation:in .7s ease-out, p 1.6s ease-in-out .7s infinite}
      @keyframes in{0%{opacity:0;box-shadow:inset 0 0 120px rgba(26,115,232,.9)}100%{opacity:1}}
      @keyframes p{50%{box-shadow:inset 0 0 6px rgba(26,115,232,.35);border-color:#4f9bff}}
      .t{position:fixed;top:10px;right:10px;font:600 12px/1 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff;background:#1a73e8;border-radius:999px;padding:7px 11px;box-shadow:0 2px 8px rgba(0,0,0,.25);animation:s .5s ease-out}
      @keyframes s{0%{transform:translateY(-14px);opacity:0}100%{transform:none;opacity:1}}
    </style><div class="b in"></div><div class="t"></div>`;
    host.__t = root.querySelector('.t');
    (document.documentElement || document.body).appendChild(host);
  }
  if (host.__t) host.__t.textContent = label;
}
// Fake cursor: follows the agent's mouse events (CSS px, viewport coordinates, same as CDP) and ripples on click.
function cursorFn(x, y, type) {
  const ID = '__flygo_bridge_cursor__';
  let host = document.getElementById(ID);
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .c{position:fixed;left:0;top:0;width:22px;height:22px;transition:transform .35s cubic-bezier(.2,.8,.2,1);filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
      .r{position:fixed;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;border:3px solid #1a73e8;opacity:0;pointer-events:none}
      .r.go{animation:rp .55s ease-out}
      @keyframes rp{0%{transform:scale(.2);opacity:.9}100%{transform:scale(1.6);opacity:0}}
    </style><svg class="c" viewBox="0 0 24 24"><path d="M3 2l7.5 19 2.4-7.6L20.5 11z" fill="#1a73e8" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><div class="r"></div>`;
    host.__c = root.querySelector('.c'); host.__r = root.querySelector('.r');
    (document.documentElement || document.body).appendChild(host);
  }
  host.__c.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
  if (type === 'mousePressed') {
    const r = host.__r;
    r.style.left = `${x}px`; r.style.top = `${y}px`;
    r.classList.remove('go'); void r.offsetWidth; r.classList.add('go');
  }
  clearTimeout(host.__hide);
  host.style.display = '';
  host.__hide = setTimeout(() => { host.style.display = 'none'; }, 8000);
}
let cursorBusy = 0;
async function cursor(tabId, p) {
  if (!p || typeof p.x !== 'number') return;
  if (p.type === 'mouseMoved' && Date.now() - cursorBusy < 40) return; // drop extra moves
  cursorBusy = Date.now();
  try { await chrome.scripting.executeScript({ target: { tabId }, func: cursorFn, args: [p.x, p.y, p.type], world: 'ISOLATED' }); } catch {}
}

async function overlay(tabId, on, label = '') {
  try { await chrome.scripting.executeScript({ target: { tabId }, func: overlayFn, args: [on, label], world: 'ISOLATED' }); } catch {}
}
function controlLabel(server) {
  const c = live.control[server];
  return c ? `🤖 ${c.agent || 'Agent'} đang điều khiển` : '';
}
/** Show / hide the effect on every tab a server controls. */
function refreshOverlays(server) {
  for (const [tabId, owner] of tabOwner) if (owner === server && attached.has(tabId)) void overlay(tabId, !!live.control[server], controlLabel(server));
}
let blinkTimer = null;
function blinkBadge() {
  let n = 0;
  clearInterval(blinkTimer);
  blinkTimer = setInterval(() => {
    chrome.action.setBadgeBackgroundColor({ color: n % 2 ? '#c2185b' : '#1a73e8' });
    if (++n >= 8) { clearInterval(blinkTimer); refreshBadge(); }
  }, 350);
}
// Page reloads remove the effect: put it back while the agent is still in control.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete' || !attached.has(tabId)) return;
  const owner = tabOwner.get(tabId);
  if (owner && live.control[owner]) void overlay(tabId, true, controlLabel(owner));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  const c = ownerConn(tabId);
  attached.delete(tabId); agentTabs.delete(tabId); tabOwner.delete(tabId); consented.delete(tabId);
  if (live.consentPending?.tabId === tabId) { live.consentPending = null; render(); }
  if (c) sendTo(c, { method: 'chrome.tabs.onRemoved', params: [tabId] }); else sendAll({ method: 'chrome.tabs.onRemoved', params: [tabId] });
  refreshBadge();
});

// Local-daemon only: older versions also reached out to remote Flygo servers (Flygo Chat pairing on 127.0.0.1:47800 and
// OIDC sign-in). Those paths are gone — this build connects to the on-machine daemon and nothing else.
const isDaemon = (server) => /^http:\/\/127\.0\.0\.1:\d+$/.test(server);
/** Forget any remote server left in storage from an older (multi-server) version. */
function pruneRemote() {
  let changed = false;
  for (const s of Object.keys(st.servers)) if (!isDaemon(s)) { delete st.servers[s]; changed = true; }
  for (const s of Object.keys(st.pairings)) if (!isDaemon(s)) { delete st.pairings[s]; changed = true; }
  for (const s of [...conns.keys()]) if (!isDaemon(s)) closeConn(s, 'local-only');
  if (changed) void save();
}

// ------------------------------------------------------------------ Flygo daemon on this machine (same-machine control)
// The Flygo daemon (new platform) runs a local bridge on a fixed loopback port. This extension auto-connects to it with no
// sign-in or pairing step: auth is the Origin (chrome-extension://<id>, which Chrome sets and web pages cannot forge) plus a
// local key the daemon trusts on first use (TOFU) and pins. One daemon per machine; it exposes the browser to this machine's
// own Flygo agents. Runs alongside the Gateway server connections above.
const DAEMON_PORTS = [47809];
async function daemonDiscover() {
  for (const port of DAEMON_PORTS) {
    const origin = `http://127.0.0.1:${port}`;
    if (st.blocked[origin]) continue;
    let d = null;
    try {
      const r = await fetch(`${origin}/bridge/hello`, { signal: AbortSignal.timeout(1200), cache: 'no-store', headers: { 'X-Flygo-Bridge': chrome.runtime.id } });
      d = r.ok ? await r.json() : null;
    } catch {}
    if (!d?.daemon) { delete st.servers[origin]; continue; }   // daemon down: drop so the connection closes
    // Kept in memory only (re-discovered each tick); the existing connect() loop picks it up. KHÔNG dùng d.ws_url (H1): extension
    // cứng hoá ws://127.0.0.1:<port>/ws nên daemon không chuyển kết nối ra ngoài máy được.
    st.servers[origin] = { user: d.name ? { name: d.name } : null, daemon: true };
    st.pairings[origin] = { ...st.pairings[origin], token: st.daemonKey, name: st.name || st.pairings[origin]?.name };
    return origin;
  }
  return null;
}

// ------------------------------------------------------------------ connections
function closeConn(server, reason) {
  const c = conns.get(server);
  if (!c) return;
  conns.delete(server);
  if (c.pingTimer) clearInterval(c.pingTimer);
  rtcClose(c);
  try { c.ws?.close(1000, reason); } catch {}
  delete live.control[server];
  live.orgs = []; live.curOrg = null;
  void detachAll(server);
}

async function tick() {
  await loaded;
  if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
  pruneRemote();   // chỉ nối daemon cùng máy; quên mọi máy chủ ngoài còn sót từ bản cũ
  await refreshName();
  if (st.disabled) { for (const s of [...conns.keys()]) closeConn(s, 'disabled'); render(); tickTimer = setTimeout(() => void tick(), 5000); return; }
  await daemonDiscover();   // Flygo daemon cùng máy: tự nối, không cần đăng nhập
  for (const server of Object.keys(st.servers)) {
    if (!conns.has(server) && isDaemon(server) && st.pairings[server]?.token) connect(server);
  }
  // Daemon biến mất (tắt / đổi cổng): đóng kết nối tương ứng.
  for (const s of [...conns.keys()]) if (!st.servers[s]) closeConn(s, 'daemon gone');
  render();
  tickTimer = setTimeout(() => void tick(), conns.size ? 30_000 : 5000);
}

function connect(server) {
  const c = { server, ws: null, state: 'connecting', rtt: null, pingAt: 0, pingTimer: null, error: null, since: null, dc: false, rtc: null, cnonce: '', authed: false };
  conns.set(server, c);
  let ws;
  // H1: cứng hoá ws://127.0.0.1:<port>/ws (từ origin daemon đã dò), KHÔNG dùng ws_url do phía kia khai → không ra ngoài máy được.
  const wsUrl = server.replace(/^http:/, 'ws:') + '/ws';
  try { ws = new WebSocket(wsUrl); } catch (e) { c.state = 'error'; c.error = String(e?.message || e); conns.delete(server); return; }
  c.ws = ws;
  ws.onopen = async () => {
    c.state = 'open'; c.error = null; c.since = Date.now();
    const bi = await browserInfo();
    c.cnonce = randomNonce();
    let ext_pub = ''; try { ext_pub = await bridgePub(); } catch {}
    ws.send(JSON.stringify({
      t: 'hello', token: st.pairings[server]?.token, ext_pub, cnonce: c.cnonce,
      client: { type: 'extension', kind: 'browser', name: st.name || bi.engine, version: VERSION, engine: bi.engine, os: bi.os },
      tools: DECLARED_TOOLS, capabilities: ['cdp'], exclusive: true, info: bi,
    }));
    c.pingTimer = setInterval(() => {
      c.pingAt = Date.now(); sendTo(c, { t: 'ping' });
      if (c.dc) sendWs(c, { t: 'ka' }); // keeps the idle WebSocket (signalling + fallback) from being cut by proxies
    }, PING_MS);
    render();
  };
  ws.onmessage = (ev) => incoming(c, ev.data);
  ws.onclose = (ev) => {
    if (conns.get(server) !== c) return;
    conns.delete(server);
    if (c.pingTimer) clearInterval(c.pingTimer);
    rtcClose(c);
    delete live.control[server];
    live.orgs = []; live.curOrg = null;
    void detachAll(server);
    if (ev.code === 4401 || ev.code === 4403) {
      // Daemon rejected the handshake (token đã đổi, hoặc extension không được phép). Giữ để thử lại; chỉ báo lỗi.
      live.lastError = 'Daemon từ chối kết nối (token đã đổi hoặc extension chưa được cho phép).';
    }
    render();
    setTimeout(() => void tick(), 3000 + Math.random() * 3000);
  };
  ws.onerror = () => { c.error = 'Không nối được máy chủ, đang thử lại…'; };
}

// ------------------------------------------------------------------ H1: xác thực daemon (thách-đáp + ghim khoá, Sếp duyệt lần đầu)
async function onAuthChallenge(c, m) {
  if (conns.get(c.server) !== c) return;
  const dpub = String(m.dpub || ''), dnonce = String(m.dnonce || ''), sig = String(m.sig || '');
  if (!dpub || !dnonce || !sig) { live.lastError = 'Bắt tay daemon thiếu dữ liệu.'; closeConn(c.server, 'bad challenge'); render(); return; }
  if (!(await verifyDaemon(dpub, authMsg('daemon', c.cnonce, dnonce), sig))) {
    live.lastError = 'Daemon không chứng minh được danh tính (chữ ký sai) — có thể tiến trình lạ chiếm cổng. Đã ngắt.';
    closeConn(c.server, 'bad daemon sig'); render(); return;
  }
  if (st.daemonPub && dpub === st.daemonPub) { st.daemonApproved = true; return void sendAuth(c, dnonce); }   // đã ghim, khớp → đáp thẳng
  if (st.daemonPub && dpub !== st.daemonPub) {
    // KHOÁ DAEMON ĐỔI (như SSH known_hosts đổi): nghi ngờ — BẮT Sếp duyệt lại ở popup; không tự đáp. Đóng kết nối (tránh timeout auth 10s).
    if (dpub === live.deniedPub) { closeConn(c.server, 'daemon denied'); return; }
    live.daemonPending = { pub: dpub, fp: await daemonFp(dpub), name: (st.servers[c.server]?.user?.name || st.pairings[c.server]?.name || ''), changed: true };
    live.lastError = 'Khoá daemon trên máy đã ĐỔI — nghi ngờ. Cần Sếp duyệt lại ở popup mới kết nối.';
    closeConn(c.server, 'khoá daemon đổi'); blinkBadge(); render();
    return;
  }
  // LẦN ĐẦU (chưa ghim): tự ghim (TOFU, như SSH lần đầu) rồi ký đáp — không bắt bấm, để fleet force-install chạy mượt.
  st.daemonPub = dpub; st.daemonApproved = true; live.lastError = null; await save();
  sendAuth(c, dnonce);
}
async function sendAuth(c, dnonce) {
  try { const sig = await bridgeSign(authMsg('ext', c.cnonce, dnonce)); c.authed = true; sendWs(c, { t: 'auth', sig }); }
  catch (e) { live.lastError = 'Không ký được bắt tay: ' + String(e?.message || e); closeConn(c.server, 'sign fail'); render(); }
}
function approveDaemon() {
  if (!live.daemonPending) return;
  st.daemonPub = live.daemonPending.pub; st.daemonApproved = true; live.daemonPending = null; live.deniedPub = ''; live.lastError = null;
  void save(); void tick();   // nối lại → thách-đáp khớp khoá đã ghim → tự đáp
}
function denyDaemon() {
  if (live.daemonPending) live.deniedPub = live.daemonPending.pub;
  live.daemonPending = null; render();
}

/** A message from the server, over the WebSocket or the WebRTC channel. */
function incoming(c, raw) {
  if (conns.get(c.server) !== c) return;
  let m;
  try { m = joinPart(JSON.parse(raw), c.server); } catch { return; }
  if (!m) return;
  if (m.t) return onFlygo(c, m);
  if (m.id !== undefined && m.method) {
    activity.set(c.server, Date.now());
    rpc(c.server, m.method, m.params).then((result) => sendTo(c, { id: m.id, result: result ?? {} }), (e) => sendTo(c, { id: m.id, error: { message: String(e?.message || e) } }));
  }
}

// ------------------------------------------------------------------ direct WebRTC channel (P2P)
// The WebSocket often goes through a CDN/proxy that stalls when a heavy page pushes megabytes of CDP events. A server
// that offers WebRTC (welcome.rtc) gets a data channel straight to it; the WebSocket stays for the handshake and fallback.
let rtcPort = null;
async function rtcConnect() {
  if (rtcPort) return rtcPort;
  await ensureOffscreen();
  if (rtcPort) return rtcPort;
  const port = chrome.runtime.connect({ name: 'rtc' });
  rtcPort = port;
  port.onDisconnect.addListener(() => {
    if (rtcPort === port) rtcPort = null;
    for (const c of conns.values()) if (c.rtc) { c.rtc = null; if (c.dc) { c.dc = false; render(); } rtcRetry(c); }
  });
  port.onMessage.addListener((m) => {
    const c = conns.get(m.id);
    if (!c?.rtc) { if (m.ev !== 'close') port.postMessage({ op: 'close', id: m.id }); return; }
    switch (m.ev) {
      case 'offer': sendWs(c, { t: 'rtc_offer', sdp: m.sdp }); break;
      case 'cand': sendWs(c, { t: 'rtc_cand', candidate: m.candidate, mid: m.mid }); break;
      case 'open': c.dc = true; c.rtc.tries = 0; render(); break;
      case 'msg': incoming(c, m.d); break;
      case 'close': {
        const was = c.dc;
        c.dc = false; c.rtc = null;
        if (was) render();
        rtcRetry(c);
        break;
      }
    }
  });
  return port;
}
async function rtcStart(c, iceServers) {
  if (c.rtc || conns.get(c.server) !== c) return;
  c.rtc = { iceServers, tries: (c.rtcTries || 0) + 1 };
  c.rtcTries = c.rtc.tries;
  try { (await rtcConnect()).postMessage({ op: 'open', id: c.server, iceServers: iceServers || [] }); }
  catch { c.rtc = null; }
}
function rtcClose(c) {
  if (c.rtc && rtcPort) try { rtcPort.postMessage({ op: 'close', id: c.server }); } catch {}
  c.rtc = null; c.dc = false;
}
/** Channel gone or never opened: the WebSocket carries on; try again later (backs off up to 5 min). */
function rtcRetry(c) {
  if (!c.rtcOffer || conns.get(c.server) !== c || c.state !== 'open') return;
  const wait = Math.min(300_000, 15_000 * 2 ** Math.min(4, (c.rtcTries || 1) - 1));
  clearTimeout(c.rtcTimer);
  c.rtcTimer = setTimeout(() => void rtcStart(c, c.rtcOffer.ice_servers), wait);
}

function onFlygo(c, m) {
  const server = c.server;
  switch (m.t) {
    case 'pong': if (c.pingAt) { c.rtt = Date.now() - c.pingAt; sendTo(c, { t: 'rtt', ms: c.rtt }); } break;
    case 'auth_challenge': {
      // H1: daemon chứng minh danh tính bằng chữ ký trên cnonce+dnonce. Verify → (ghim/duyệt lần đầu) → ký đáp.
      void onAuthChallenge(c, m);
      return;
    }
    case 'welcome': {
      // H1 chống hạ cấp: đã ghim khoá daemon mà lại được welcome KHÔNG qua thách-đáp = nghi tiến trình lạ giả daemon cũ. Ngắt.
      if (st.daemonPub && !c.authed) { live.lastError = 'Daemon bỏ qua xác thực khoá (nghi tiến trình lạ chiếm cổng). Đã ngắt.'; closeConn(server, 'downgrade'); render(); return; }
      live.uploadRoots = Array.isArray(m.upload_roots) ? m.upload_roots.map(String) : [];
      const k = m.client || m.browser;
      if (k) {
        st.pairings[server] = { ...st.pairings[server], browser_id: k.id, name: k.name, slug: k.slug };
        if (!st.name) st.name = k.name;
        // Tên tự đặt khác tên máy chủ đang giữ (ghép từ trước khi biết email / người dùng): đồng bộ một lần mỗi kết nối.
        else if (st.nameSource === 'auto' && k.name !== st.name && !c.nameSynced) { c.nameSynced = true; sendTo(c, { t: 'rename', name: st.name }); }
        void save();
      }
      live.orgs = Array.isArray(m.orgs) ? m.orgs : [];   // tổ chức daemon này phục vụ cho chủ máy
      if (m.latest_version && newer(m.latest_version, VERSION)) live.update = { latest_version: m.latest_version, download_url: m.download_url };
      if (m.rtc) { c.rtcOffer = m.rtc; void rtcStart(c, m.rtc.ice_servers); }
      break;
    }
    case 'orgs': live.orgs = Array.isArray(m.orgs) ? m.orgs : []; break;   // daemon báo danh sách org thay đổi
    case 'org': live.curOrg = m.org ? { id: m.org, name: m.name } : null; break;   // org agent đang dùng
    case 'rtc_answer': if (c.rtc && rtcPort) rtcPort.postMessage({ op: 'answer', id: c.server, sdp: m.sdp }); return;
    case 'rtc_cand': if (c.rtc && rtcPort) rtcPort.postMessage({ op: 'cand', id: c.server, candidate: m.candidate, mid: m.mid }); return;
    case 'renamed':
      st.pairings[server] = { ...st.pairings[server], name: m.name, slug: m.slug };
      // Khác tên mình vừa gửi = đổi từ phía Flygo (trang quản trị, agent browser_rename): coi như người dùng đặt, không tự đè.
      if (m.name && m.name !== st.name) st.nameSource = 'user';
      st.name = m.name || st.name;
      void save();
      break;
    case 'revoked':
      delete st.pairings[server]; delete st.servers[server]; st.blocked[server] = true;
      closeConn(server, 'revoked');
      void save();
      break;
    case 'control': {
      const was = !!live.control[server];
      if (m.active) live.control[server] = { agent: m.agent, machine: m.machine, since: Date.now(), taken_from: m.taken_from };
      else delete live.control[server];
      refreshBadge();
      refreshOverlays(server);
      if (m.active && !was) blinkBadge();
      break;
    }
    case 'update': if (m.required || (m.latest_version && newer(m.latest_version, VERSION))) live.update = m; break;
    case 'notice': live.notice = { text: m.text, at: Date.now() }; break;
    case 'secret_cancel': secretCancel(m.id); break;
    case 'error': c.error = m.message || m.code; if (m.code === 'outdated') live.update = { required: true, download_url: m.download_url }; break;
  }
  render();
}

function newer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

// ------------------------------------------------------------------ badge + popup
const openConns = () => [...conns.values()].filter((c) => c.state === 'open');
function refreshBadge() {
  const active = Object.keys(live.control).length > 0;
  const on = openConns().length > 0;
  chrome.action.setBadgeBackgroundColor({ color: active ? '#c2185b' : on ? '#1e9e5a' : '#9aa4b1' });
  chrome.action.setBadgeText({ text: active ? 'AI' : on ? String(openConns().length > 1 ? openConns().length : ' ') : '' });
  chrome.action.setTitle({ title: active ? `Flygo Browser Bridge: ${Object.values(live.control)[0].agent} đang điều khiển` : on ? `Flygo Browser Bridge: đã kết nối ${openConns().length} máy chủ` : 'Flygo Browser Bridge: chưa kết nối' });
}

async function snapshot() {
  await loaded;
  const origin = Object.keys(st.servers).find((s) => st.servers[s]?.daemon) || null;
  const c = origin ? conns.get(origin) : null;
  const state = st.disabled ? 'offline' : !origin ? 'down' : !c ? 'connecting' : c.state === 'open' ? 'online' : c.error ? 'error' : 'connecting';
  const cur = live.curOrg?.id || null;
  return {
    version: VERSION, name: st.name, nameSource: st.nameSource, disabled: st.disabled,
    connected: openConns().length > 0,
    daemon: {
      up: !!origin, state, port: origin ? (Number(new URL(origin).port) || DAEMON_PORTS[0]) : DAEMON_PORTS[0],
      slug: origin ? (st.pairings[origin]?.slug || null) : null, daemonName: origin ? (st.servers[origin]?.user?.name || null) : null,
      rtt: c?.rtt ?? null, since: c?.since ?? null, lastAt: origin ? (activity.get(origin) ?? null) : null, error: c?.error ?? null,
      authed: c?.authed ?? false, pinned: !!st.daemonPub,
    },
    orgs: (live.orgs || []).map((o) => ({ id: o.id, name: o.name, host: o.host, owner: o.owner, current: !!(cur && o.id === cur) })),
    daemonPending: live.daemonPending ? { fp: live.daemonPending.fp, name: live.daemonPending.name, changed: !!live.daemonPending.changed } : null,
    consentPending: live.consentPending ? { title: live.consentPending.title, url: live.consentPending.url } : null,
    tabConsent: st.tabConsent,
    control: live.control, attached: attached.size, agentTabs: agentTabs.size, lastError: live.lastError,
    secrets: { pending: pendingList(), saved: await vaultList().catch(() => []), offers: vaultOffers() },
    update: live.update, notice: live.notice && Date.now() - live.notice.at < 60_000 ? live.notice : null, net: await net.summary(),
  };
}
function render() { refreshBadge(); chrome.runtime.sendMessage({ type: 'state' }).catch(() => {}); }

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg?.target === 'offscreen') return;
  (async () => {
    await loaded;
    switch (msg.type) {
      case 'get': return snapshot();
      case 'rename': {
        const r = userRename(msg.name, await nameSignals());   // trống = quay về tên tự đặt
        const changed = r.name !== st.name;
        st.name = r.name; st.nameSource = r.source; await save();
        if (changed) sendAll({ t: 'rename', name: st.name });
        return snapshot();
      }
      case 'refresh_name': await refreshName(); return snapshot();
      case 'stop': sendAll({ t: 'stop' }); await detachAll(); live.control = {}; render(); return snapshot();
      case 'preview_effect': {
        // Popup "thử hiệu ứng" (kiểm tra): show the effect on the active tab for 3 s.
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) { await overlay(tab.id, true, '🤖 Agent đang điều khiển'); setTimeout(() => void overlay(tab.id, false), 3000); blinkBadge(); }
        return snapshot();
      }
      case 'toggle': st.disabled = !st.disabled; await save(); if (st.disabled) { for (const s of [...conns.keys()]) closeConn(s, 'disabled'); await detachAll(); } void tick(); return snapshot();
      case 'show_agent': await showAgentTab(null); return snapshot();
      case 'vault_delete': await vaultDelete(String(msg.origin || '')); return snapshot();
      case 'approve_daemon': approveDaemon(); return snapshot();                 // H1: Sếp tin khoá daemon
      case 'deny_daemon': denyDaemon(); return snapshot();
      case 'approve_tab': if (live.consentPending) { consented.add(live.consentPending.tabId); live.consentPending = null; render(); } return snapshot();   // H1: cho agent dùng tab đang mở
      case 'deny_tab': live.consentPending = null; render(); return snapshot();
      case 'set_tab_consent': st.tabConsent = !!msg.on; if (!st.tabConsent) consented.clear(); await save(); render(); return snapshot();
      case 'vault_fill': return { ok: await vaultFill(secretDeps, String(msg.id || '')) };   // M2: Sếp bấm điền mật khẩu đã nhớ
    }
  })().then(reply, (e) => reply({ error: String(e?.message || e) }));
  return true;
});

// ------------------------------------------------------------------ lifecycle
chrome.alarms.create('tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'tick') void tick(); if (a.name === 'net-retention') void net.retention(); });
chrome.alarms.create('net-retention', { periodInMinutes: 30 });
chrome.runtime.onStartup.addListener(() => void tick());
// Khi vừa cài: không hỏi tên nữa, tick() tự đặt tên (naming.js) và nối ngay; người dùng đổi tên ở popup nếu muốn.
chrome.runtime.onInstalled.addListener(() => void tick());
// For debugging from chrome://extensions (inspect service worker).
globalThis.__flygo = { st, live, net, attached, conns, tabOwner };
void tick();
