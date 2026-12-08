// bun test (trong browser-extension/): tên trình duyệt tự đặt, không có bước đặt tên bắt buộc.
import { describe, expect, test } from 'bun:test';
import { chromeEmail, defaultName, flygoUserName, migrateSource, osLabel, pickAutoName, resolveName, userRename } from '../naming.js';

describe('tên mặc định', () => {
  test('Chrome · macOS, bỏ số phiên bản', () => {
    expect(defaultName({ engine: 'Chrome 131', os: 'macOS' })).toBe('Chrome · macOS');
    expect(defaultName({ engine: 'Edge 130', os: 'Windows' })).toBe('Edge · Windows');
    expect(defaultName({ engine: 'Chromium', os: 'Linux x86_64' })).toBe('Chromium · Linux');
    expect(defaultName({ engine: 'Chrome', os: '' })).toBe('Chrome');
    expect(defaultName({})).toBe('Trình duyệt');
  });
  test('nhận các kiểu platform', () => {
    expect(osLabel('MacIntel')).toBe('macOS');
    expect(osLabel('Win32')).toBe('Windows');
    expect(osLabel('Chrome OS')).toBe('ChromeOS');
    expect(osLabel('Android')).toBe('Android');
  });
});

describe('thứ tự nguồn tên', () => {
  const base = { engine: 'Chrome 131', os: 'macOS' };
  test('1. email Chrome trước', () => {
    expect(pickAutoName({ ...base, email: 'nv@dnd-global.com', flygoUser: 'Nguyễn Văn A' })).toEqual({ name: 'nv@dnd-global.com', from: 'email' });
  });
  test('1b. không có email thì dùng người dùng Flygo biết lúc ghép', () => {
    expect(pickAutoName({ ...base, email: '', flygoUser: 'Nguyễn Văn A' })).toEqual({ name: 'Nguyễn Văn A', from: 'flygo' });
  });
  test('3. cuối cùng là tên mặc định', () => {
    expect(pickAutoName(base)).toEqual({ name: 'Chrome · macOS', from: 'default' });
  });
  test('chuỗi không phải email thì bỏ', () => {
    expect(pickAutoName({ ...base, email: 'abc' }).from).toBe('default');
  });
  test('cắt 60 ký tự', () => {
    expect(pickAutoName({ ...base, flygoUser: 'x'.repeat(80) }).name.length).toBe(60);
  });
  test('người dùng Flygo: bỏ daemon (chỉ là tên máy), nhận chuỗi hoặc {email,name}', () => {
    expect(flygoUserName({ 'http://127.0.0.1:47809': { daemon: true, user: { name: 'macmini' } } })).toBe('');
    expect(flygoUserName({ 'https://a': { user: 'ba' } })).toBe('ba');
    expect(flygoUserName({ 'https://a': { user: { name: 'Ba', email: 'ba@x.vn' } } })).toBe('ba@x.vn');
    expect(flygoUserName({ 'https://a': { user: null }, 'https://b': { user: { name: 'Bé' } } })).toBe('Bé');
  });
});

describe('tên tự đặt và tên người dùng gõ', () => {
  const sig = { engine: 'Chrome 131', os: 'macOS' };
  test('tự đặt: cập nhật khi có nguồn tốt hơn', () => {
    expect(resolveName({ name: '', source: 'auto' }, sig)).toEqual({ name: 'Chrome · macOS', source: 'auto', changed: true });
    expect(resolveName({ name: 'Chrome · macOS', source: 'auto' }, sig).changed).toBe(false);
    expect(resolveName({ name: 'Chrome · macOS', source: 'auto' }, { ...sig, email: 'a@b.vn' })).toEqual({ name: 'a@b.vn', source: 'auto', changed: true });
  });
  test('tên người dùng gõ thì giữ nguyên dù có email', () => {
    expect(resolveName({ name: 'Chrome công việc', source: 'user' }, { ...sig, email: 'a@b.vn' })).toEqual({ name: 'Chrome công việc', source: 'user', changed: false });
  });
  test('đổi tên ở popup; trống = quay về tự đặt', () => {
    expect(userRename('  Edge ở nhà ', sig)).toEqual({ name: 'Edge ở nhà', source: 'user' });
    expect(userRename('', { ...sig, email: 'a@b.vn' })).toEqual({ name: 'a@b.vn', source: 'auto' });
  });
  test('đọc từ bản cũ: đã bấm Lưu ở trang đặt tên = tên người dùng, còn lại tự đặt', () => {
    expect(migrateSource({ name: 'Chrome công việc', named: true })).toBe('user');
    expect(migrateSource({ name: 'Chrome 131', named: false })).toBe('auto');
    expect(migrateSource({ name: '', named: true })).toBe('auto');   // bấm "Để sau"
    expect(migrateSource({})).toBe('auto');
    expect(migrateSource({ nameSource: 'user', name: 'x' })).toBe('user');
  });
});

describe('email Chrome', () => {
  const api = (granted, email) => ({
    permissions: { contains: async () => granted },
    identity: { getProfileUserInfo: async (o) => { expect(o).toEqual({ accountStatus: 'ANY' }); return { email, id: '1' }; } },
  });
  test('có quyền thì đọc email', async () => { expect(await chromeEmail(api(true, 'a@b.vn'))).toBe('a@b.vn'); });
  test('chưa có quyền thì không gọi, trả rỗng', async () => {
    const a = api(false, 'a@b.vn'); a.identity.getProfileUserInfo = () => { throw new Error('không được gọi'); };
    expect(await chromeEmail(a)).toBe('');
  });
  test('chưa đăng nhập Chrome / API lỗi / không có API', async () => {
    expect(await chromeEmail(api(true, ''))).toBe('');
    expect(await chromeEmail({ permissions: { contains: async () => true }, identity: { getProfileUserInfo: async () => { throw new Error('x'); } } })).toBe('');
    expect(await chromeEmail({})).toBe('');
  });
});
