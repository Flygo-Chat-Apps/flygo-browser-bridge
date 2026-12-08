// Tên trình duyệt tự đặt, không bắt người dùng gõ. Thứ tự:
//   1. email đã đăng nhập Chrome (chrome.identity.getProfileUserInfo, chỉ có khi được quyền "identity.email"),
//      rồi tên/email người dùng Flygo biết lúc ghép (máy chủ trả về `user`);
//   2. tên profile trình duyệt: Chrome/Edge KHÔNG có API cho extension đọc tên profile, nên bỏ qua bước này;
//   3. tên mặc định "<Trình duyệt> · <Hệ điều hành>", ví dụ "Chrome · macOS".
// Email chỉ làm nhãn hiển thị, đi tới Flygo (máy chủ / daemon) như mọi tên trình duyệt, không gửi nơi khác.
// Người dùng vẫn đổi tên ở popup; tên tự đặt (source "auto") được cập nhật khi có nguồn tốt hơn, tên người dùng gõ
// (source "user") thì giữ nguyên. Xoá trống ô tên ở popup = quay về tên tự đặt.

export const MAX_NAME = 60;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

export function osLabel(platform) {
  const p = String(platform || '').toLowerCase();
  if (!p) return '';
  if (p.startsWith('mac')) return 'macOS';
  if (p.startsWith('win')) return 'Windows';
  if (p.includes('cros') || p.includes('chrome os') || p.includes('chromeos')) return 'ChromeOS';
  if (p.includes('android')) return 'Android';
  if (p.includes('linux')) return 'Linux';
  return clean(platform);
}

/** "Chrome 131" -> "Chrome"; giữ Edge / Chromium. */
export function engineLabel(engine) {
  const e = clean(engine).replace(/\s+\d[\d.]*$/, '');
  return e || 'Trình duyệt';
}

export function defaultName({ engine, os } = {}) {
  const o = osLabel(os);
  return clean(o ? `${engineLabel(engine)} · ${o}` : engineLabel(engine));
}

/** Tên người dùng Flygo đã biết qua các lần ghép (servers[*].user là chuỗi hoặc {name, email}). */
export function flygoUserName(servers) {
  for (const info of Object.values(servers || {})) {
    if (!info || info.daemon) continue;            // daemon chỉ trả tên máy, không phải người dùng
    const u = info.user;
    const v = typeof u === 'string' ? u : (u?.email || u?.name);
    if (clean(v)) return clean(v);
  }
  return '';
}

/** Chọn tên tự đặt từ các nguồn đã có. */
export function pickAutoName({ email, flygoUser, engine, os } = {}) {
  if (clean(email).includes('@')) return { name: clean(email), from: 'email' };
  if (clean(flygoUser)) return { name: clean(flygoUser), from: 'flygo' };
  return { name: defaultName({ engine, os }), from: 'default' };
}

/** Đọc email Chrome nếu được phép; không có quyền / chưa đăng nhập thì trả ''. Không bao giờ ném lỗi. */
export async function chromeEmail(api = globalThis.chrome) {
  try {
    if (!api?.identity?.getProfileUserInfo) return '';
    if (api.permissions?.contains && !(await api.permissions.contains({ permissions: ['identity.email'] }))) return '';
    const info = await api.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    return clean(info?.email);
  } catch { return ''; }
}

/**
 * Nguồn của tên đang lưu khi đọc từ bản cũ (chưa có nameSource): người dùng đã bấm Lưu ở trang đặt tên cũ (named) thì
 * coi là tên người dùng gõ; còn lại (tên máy chủ tự gán, hoặc chưa có) là tự đặt.
 */
export function migrateSource(saved) {
  if (saved?.nameSource === 'user' || saved?.nameSource === 'auto') return saved.nameSource;
  return saved?.named && clean(saved?.name) ? 'user' : 'auto';
}

/**
 * Tính tên mới. Trả {name, source, changed}.
 *   - source "user": giữ tên người dùng gõ.
 *   - source "auto": luôn theo pickAutoName.
 */
export function resolveName(cur, signals) {
  const source = cur?.source === 'user' && clean(cur?.name) ? 'user' : 'auto';
  const name = source === 'user' ? clean(cur.name) : pickAutoName(signals).name;
  return { name, source, changed: name !== (cur?.name ?? '') || source !== cur?.source };
}

/** Người dùng gõ tên ở popup. Trống = quay về tên tự đặt. */
export function userRename(input, signals) {
  const n = clean(input);
  if (n) return { name: n, source: 'user' };
  return { name: pickAutoName(signals).name, source: 'auto' };
}
