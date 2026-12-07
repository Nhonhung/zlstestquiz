const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const fmt = (s) => `${Math.floor(s / 60)}:${pad(Math.round(s % 60))}`;

async function render() {
  const { autoSolve = true, speed = 'keep', state = {}, logs = [] } = await chrome.storage.local.get(['autoSolve', 'speed', 'state', 'logs']);
  $('auto').checked = !!autoSolve;
  $('speed').value = speed;

  const st = $('status');
  st.className = 'status ' + (state.status === 'error' ? 'error' : state.status === 'done' ? 'done' : '');
  st.textContent = state.detail || 'Sẵn sàng.';

  const rp = $('report');
  if (state.report && state.status === 'done') {
    const r = state.report;
    const dur = r.seconds < 60 ? `${r.seconds} giây` : `${Math.floor(r.seconds / 60)} phút ${r.seconds % 60} giây`;
    const lines = [];
    if (r.mode !== 'page') lines.push(['Video', r.videos + (r.skipped ? ` (bỏ qua ${r.skipped})` : '')], ['Quiz trong video', r.quizVideo]);
    if (r.mode !== 'video') lines.push(['Câu hỏi đã giải', r.solved]);
    lines.push(['Thời gian', dur]);
    if (r.wrong.length) lines.push(['Có thể bị chấm sai', r.wrong.length]);
    rp.hidden = false;
    rp.innerHTML = '';
    const t = document.createElement('b'); t.textContent = '📋 Báo cáo — đã dừng'; rp.appendChild(t);
    for (const [k, v] of lines) {
      const d = document.createElement('div');
      const a = document.createElement('span'); a.textContent = k;
      const c = document.createElement('span'); c.textContent = String(v);
      d.append(a, c); rp.appendChild(d);
    }
  } else rp.hidden = true;

  const m = $('manual');
  const items = [
    ...(state.manual || []).map((x) => 'mốc ' + fmt(x)),
    ...(state.manualText || []),
  ];
  if (items.length) {
    m.hidden = false;
    m.textContent = '⚠ Cần tự xử lý: ' + items.join(', ');
  } else m.hidden = true;

  const box = $('logs');
  box.innerHTML = '';
  for (const l of logs.slice(-80)) {
    const d = document.createElement('div');
    d.className = l.level;
    const t = new Date(l.t);
    d.textContent = `[${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}] ${l.msg}`;
    box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
}

async function sendCmd(tab, type) {
  try {
    return await chrome.tabs.sendMessage(tab.id, { type });          // tới mọi frame
  } catch (_) {
    // Content script chưa có (tab mở trước khi cài) → inject thủ công vào tất cả frame
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['injected_script.js'], world: 'MAIN' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content_script.js'] });
    await new Promise((r) => setTimeout(r, 400));
    return chrome.tabs.sendMessage(tab.id, { type });
  }
}

async function start(type, waitingText, failText) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  await chrome.storage.local.set({ state: { status: 'scanning', detail: waitingText, manual: [], manualText: [] } });
  try {
    await sendCmd(tab, type);
  } catch (e) {
    await chrome.storage.local.set({ state: { status: 'error', detail: 'Không chạy được trên tab này (cần domain trong manifest).' } });
    return;
  }
  setTimeout(async () => {
    const { state = {} } = await chrome.storage.local.get('state');
    if (state.detail === waitingText) {
      await chrome.storage.local.set({ state: { status: 'error', detail: failText } });
    }
  }, 12000);
}

$('scan').addEventListener('click', () =>
  start('SCAN', 'Đang tìm video...', 'Không thấy <video> nào. Hãy mở trang có video quiz.'));
$('page').addEventListener('click', () =>
  start('PAGE_SOLVE', 'Đang tìm câu hỏi...', 'Không thấy câu hỏi nào (ô chọn + nút Gửi) trên trang.'));
$('auto-all').addEventListener('click', () =>
  start('AUTO', 'Đang tìm video...', 'Không thấy video hay câu hỏi nào trên trang.'));
$('speed').addEventListener('change', (e) => chrome.storage.local.set({ speed: e.target.value }));
$('stop').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) { try { await chrome.tabs.sendMessage(tab.id, { type: 'STOP' }); } catch (_) {} }
  await chrome.storage.local.set({ state: { status: 'idle', detail: 'Đã dừng.' } });
});

$('auto').addEventListener('change', (e) => chrome.storage.local.set({ autoSolve: e.target.checked }));
$('clear').addEventListener('click', () => chrome.storage.local.set({ logs: [] }));
chrome.storage.onChanged.addListener(render);
render();
