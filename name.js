// Trang đặt tên trình duyệt (hiện khi vừa cài). Gửi tên về service worker rồi đóng.
const input = document.getElementById('name');
const save = document.getElementById('save');
const skip = document.getElementById('skip');

// Gợi ý sẵn tên theo trình duyệt đang chạy.
(async () => {
  try {
    const s = await chrome.runtime.sendMessage({ type: 'get' });
    if (s?.name) input.value = s.name;
    else {
      const ua = navigator.userAgentData;
      const b = (ua?.brands || []).find((x) => /Edge|Google Chrome|Chromium/i.test(x.brand));
      input.placeholder = b ? `Ví dụ: ${/Edge/i.test(b.brand) ? 'Edge' : 'Chrome'} công việc` : input.placeholder;
    }
  } catch {}
  input.focus();
})();

async function submit(name) {
  save.disabled = true;
  try {
    if (name) await chrome.runtime.sendMessage({ type: 'rename', name });
    else await chrome.runtime.sendMessage({ type: 'naming_done' });
  } catch {}
  window.close();
}

save.addEventListener('click', () => submit(input.value.trim()));
skip.addEventListener('click', () => submit(''));
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.trim()) submit(input.value.trim()); });
