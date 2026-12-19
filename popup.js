// Status only: the connection to the local Flygo daemon, the organizations it serves, and who is controlling.
// Logging / interception are set by the agent through tools, not here.
const $ = (id) => document.getElementById(id);
const ask = (msg) => chrome.runtime.sendMessage(msg);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const host = (u) => { try { return new URL(u).host; } catch { return u; } };
const slugify = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return 'vừa xong';
  if (s < 3600) return `${Math.round(s / 60)} phút trước`;
  if (s < 86400) return `${Math.round(s / 3600)} giờ trước`;
  return `${Math.round(s / 86400)} ngày trước`;
}
const initial = (s) => (String(s || '').trim()[0] || '?').toUpperCase();
let editing = false;
let last = null;

function renderTag(s) {
  const slug = editing ? slugify($('name').value) : (s.daemon?.slug || '');
  $('tag').innerHTML = slug ? `Tag trong chat: <code>@${esc(slug)}</code>` : '';
}

function render(s) {
  if (!s || s.error) return;
  last = s;
  $('ver').textContent = `Phiên bản ${s.version}`;
  const ctl = Object.entries(s.control || {});
  const d = s.daemon || {};
  let cls = '';
  if (ctl.length) {
    cls = 'ai';
    $('stTitle').textContent = ctl.length > 1 ? `${ctl.length} agent đang điều khiển` : `${ctl[0][1].agent || 'Agent'} đang điều khiển`;
    $('stSub').textContent = 'Trình duyệt đang được AI dùng';
  } else if (s.disabled) { cls = 'bad'; $('stTitle').textContent = 'Đã tạm ngắt'; $('stSub').textContent = 'Agent không dùng được trình duyệt này.'; }
  else if (s.connected) { cls = 'on'; $('stTitle').textContent = 'Đã kết nối'; $('stSub').textContent = 'Agent dùng được trình duyệt này'; }
  else if (d.state === 'connecting') { cls = 'warn'; $('stTitle').textContent = 'Đang nối…'; $('stSub').textContent = s.lastError || 'Đang bắt tay với daemon…'; }
  else if (d.state === 'error') { cls = 'bad'; $('stTitle').textContent = 'Lỗi kết nối'; $('stSub').textContent = d.error || s.lastError || 'Đang thử lại…'; }
  else { cls = 'bad'; $('stTitle').textContent = 'Chưa thấy daemon'; $('stSub').textContent = s.lastError || `Chưa thấy Flygo daemon ở 127.0.0.1:${d.port || 47809}. Mở Flygo trên máy này.`; }
  $('status').className = 'card status ' + cls;
  $('resume').classList.toggle('hidden', !s.disabled);
  $('show').classList.toggle('hidden', !(ctl.length || s.agentTabs));

  $('control').classList.toggle('hidden', !ctl.length);
  $('ctlWho').innerHTML = ctl.map(([, c]) => `<div><b>${esc(c.agent || 'agent')}</b>${c.machine ? ` @ ${esc(c.machine)}` : ''}<small>${esc(ago(c.since))}</small></div>`).join('');

  const logOn = !!s.net?.logging;
  $('stats').innerHTML = `<span class="pill${s.attached ? ' live' : ''}">Tab <b>${s.attached}</b></span>`
    + `<span class="pill${s.net?.rules ? ' live' : ''}">Quy tắc <b>${s.net?.rules ?? 0}</b></span>`
    + `<span class="pill${logOn ? ' live' : ''}">Log <b>${logOn ? (s.net.entries ?? 0) : 'tắt'}</b></span>`;

  if (!editing) $('name').value = s.name || '';
  renderTag(s);
  $('nameHint').classList.toggle('hidden', s.nameSource !== 'auto');
  void showUseEmail(s);

  // Daemon (hàng chính) + các tổ chức agent dùng được qua daemon (thụt vào dưới).
  const dLabel = { online: 'Trực tuyến', connecting: 'Đang nối', error: 'Lỗi', offline: 'Tạm ngắt', down: 'Không thấy' };
  const dBadge = { online: 'online', connecting: 'connecting', error: 'error', offline: 'error', down: 'error' }[d.state] || 'error';
  const when = d.lastAt ? ago(d.lastAt) : d.since ? ago(d.since) : '';
  const whenTip = d.lastAt ? `Agent dùng lần cuối ${ago(d.lastAt)}` : d.since ? `Nối từ ${ago(d.since)}` : '';
  const lat = d.state === 'online' && d.rtt ? `<span class="lat" title="WebSocket nội bộ (loopback)">WS ${d.rtt} ms</span>` : '';
  const sub = d.daemonName || `127.0.0.1:${d.port || 47809}`;
  const orgs = s.orgs || [];
  const orgRows = orgs.map((o) => {
    const b = o.current ? '<span class="badge online">Đang dùng</span>' : '<span class="badge ready">Sẵn sàng</span>';
    const meta = [host(o.host || '') || o.id, o.owner].filter(Boolean).map(esc).join(' · ');
    return `<div class="org"><div class="av">${esc(initial(o.name || o.id))}</div>`
      + `<div class="meta"><div class="h">${esc(o.name || o.id)}</div><div class="u">${meta}</div></div>`
      + `<div class="side">${b}</div></div>`;
  }).join('');
  $('daemon').innerHTML = `<div class="daemon" title="${esc(d.error || '')}">`
    + `<div class="dIc"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg></div>`
    + `<div class="meta"><div class="h">Daemon trên máy này</div><div class="u">${lat}${esc(sub)}</div></div>`
    + `<div class="side"><span class="badge ${dBadge}">${dLabel[d.state] || d.state}</span>${when ? `<span class="t" title="${esc(whenTip)}">${esc(when)}</span>` : ''}</div></div>`
    + (d.state === 'online'
      ? (orgRows
        ? `<div class="orgWrap"><div class="orgHint">Tổ chức agent dùng được qua daemon:</div>${orgRows}</div>`
        : '<div class="orgEmpty">Chưa có tổ chức nào qua daemon này.</div>')
      : '');

  const note = s.update ? `Có bản ${esc(s.update.latest_version || 'mới')}${s.update.required ? ' (bắt buộc)' : ''}${s.update.download_url ? ` · <a href="${esc(s.update.download_url)}" target="_blank">tải zip</a>` : ''}` : s.notice?.text ? esc(s.notice.text) : '';
  $('notice').innerHTML = note;
  $('notice').classList.toggle('hidden', !note);

  // H1: khoá daemon ĐỔI → cảnh báo, chỉ nối lại khi Sếp duyệt (như SSH known_hosts đổi).
  const dp = s.daemonPending;
  $('daemonPending').innerHTML = dp ? '<div class="aTitle">⚠️ Khoá daemon trên máy đã đổi</div>'
    + `<div class="aBody">Vân tay mới: <code>${esc(dp.fp)}</code>${dp.name ? ' · ' + esc(dp.name) : ''}. Chỉ bấm "Tin khoá này" nếu Sếp vừa cài lại Flygo trên máy. Nếu không, có thể một chương trình lạ đang giả daemon.</div>`
    + '<div class="aRow"><button id="approveDaemon" class="primary">Tin khoá này</button><button id="denyDaemon">Không</button></div>' : '';
  $('daemonPending').classList.toggle('hidden', !dp);
  if (dp) { $('approveDaemon').onclick = async () => render(await ask({ type: 'approve_daemon' })); $('denyDaemon').onclick = async () => render(await ask({ type: 'deny_daemon' })); }

  // H1: agent xin dùng tab Sếp đang mở sẵn.
  const cp = s.consentPending;
  $('consentPending').innerHTML = cp ? '<div class="aTitle">Agent muốn dùng tab đang mở của Sếp</div>'
    + `<div class="aBody">${esc(cp.title || host(cp.url) || 'Tab hiện tại')}</div>`
    + '<div class="aRow"><button id="approveTab" class="primary">Cho phép</button><button id="denyTab">Từ chối</button></div>' : '';
  $('consentPending').classList.toggle('hidden', !cp);
  if (cp) { $('approveTab').onclick = async () => render(await ask({ type: 'approve_tab' })); $('denyTab').onclick = async () => render(await ask({ type: 'deny_tab' })); }

  // M2: mật khẩu đã nhớ — chỉ điền khi Sếp bấm.
  const offers = s.secrets?.offers || [];
  $('offers').innerHTML = offers.map((o) => `<div class="mg"><span>Điền mật khẩu đã nhớ cho <b>${esc(host(o.origin))}</b>${o.agent ? ' (' + esc(o.agent) + ')' : ''}?</span><button data-id="${esc(o.id)}">Điền</button></div>`).join('');
  $('offers').classList.toggle('hidden', !offers.length);
  for (const b of $('offers').querySelectorAll('button')) b.onclick = async () => { await ask({ type: 'vault_fill', id: b.dataset.id }); void refresh(); };

  $('tabConsent').checked = !!s.tabConsent;

  // Waiting for the owner to send a password / code through the link the agent shared.
  const waits = s.secrets?.pending || [];
  const kindName = { password: 'mật khẩu', otp: 'mã OTP', text: 'giá trị' };
  $('secretWait').innerHTML = waits.map((w) => {
    const left = Math.max(0, Math.round((w.exp - Date.now()) / 1000));
    return `<div>Đang chờ ${kindName[w.kind] || 'giá trị'} cho <b>${esc(host(w.origin))}</b>${w.agent ? ` (${esc(w.agent)})` : ''} · còn ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</div>`;
  }).join('');
  $('secretWait').classList.toggle('hidden', !waits.length);
  const saved = s.secrets?.saved || [];
  $('vaultBox').classList.toggle('hidden', !saved.length);
  $('vault').innerHTML = saved.map((v) => `<div class="mg"><span title="${esc(v.label)}">${esc(host(v.origin))}</span><button data-origin="${esc(v.origin)}">Xoá</button></div>`).join('');
  for (const b of $('vault').querySelectorAll('button')) b.onclick = async () => render(await ask({ type: 'vault_delete', origin: b.dataset.origin }));

  $('disable').textContent = s.disabled ? 'Nối lại agent' : 'Tạm ngắt agent';
}

async function refresh() { render(await ask({ type: 'get' })); }
chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'state') void refresh(); });
$('gear').onclick = () => { const m = $('manual'); m.classList.toggle('hidden'); $('gear').classList.toggle('on', !m.classList.contains('hidden')); };
$('stop').onclick = async () => render(await ask({ type: 'stop' }));
$('resume').onclick = async () => render(await ask({ type: 'toggle' }));
$('disable').onclick = async () => render(await ask({ type: 'toggle' }));
$('show').onclick = async () => { await ask({ type: 'show_agent' }); window.close(); };
$('preview').onclick = async () => render(await ask({ type: 'preview_effect' }));
$('tabConsent').onchange = async () => render(await ask({ type: 'set_tab_consent', on: $('tabConsent').checked }));

// Copy the browser name to the clipboard.
$('copyName').onclick = async () => {
  const name = (last?.name || $('name').value || '').trim();
  if (!name) return;
  try { await navigator.clipboard.writeText(name); } catch { return; }
  $('copyName').classList.add('ok');
  setTimeout(() => $('copyName').classList.remove('ok'), 1200);
};

$('name').onfocus = () => { editing = true; if (last) renderTag(last); };
$('name').oninput = () => { if (last) renderTag(last); };
$('name').onblur = async () => {
  editing = false;
  const name = $('name').value.trim();
  // Trống: quay về tên tự đặt (chỉ khi đang dùng tên tự gõ). Không bắt buộc đặt tên.
  if (name === last?.name || (!name && last?.nameSource !== 'user')) return last && render(last);
  render(await ask({ type: 'rename', name }));
};
$('name').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };

// Email Chrome là quyền tuỳ chọn (không làm Chrome hỏi lại quyền khi cập nhật): chỉ xin khi người dùng bấm.
async function showUseEmail(s) {
  let has = true;
  try { has = await chrome.permissions.contains({ permissions: ['identity.email'] }); } catch {}
  $('useEmail').classList.toggle('hidden', has || s.nameSource !== 'auto' || String(s.name || '').includes('@'));
}
$('useEmail').onclick = async () => {
  let ok = false;
  try { ok = await chrome.permissions.request({ permissions: ['identity.email'] }); } catch {}
  if (ok) render(await ask({ type: 'refresh_name' }));
};

void refresh();
setInterval(refresh, 2000);
