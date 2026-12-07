// Service worker: gom log/state từ mọi frame vào chrome.storage.local (tuần tự để tránh ghi đè).
let chain = Promise.resolve();

chrome.runtime.onMessage.addListener((m) => {
  if (!m) return;
  if (m.type === 'LOG') {
    chain = chain.then(async () => {
      const { logs = [] } = await chrome.storage.local.get('logs');
      logs.push(m.entry);
      await chrome.storage.local.set({ logs: logs.slice(-300) });
    }).catch(() => {});
  } else if (m.type === 'STATE') {
    chain = chain.then(async () => {
      const { state = {} } = await chrome.storage.local.get('state');
      await chrome.storage.local.set({ state: { ...state, ...m.patch } });
    }).catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get({ autoSolve: true }, (v) => chrome.storage.local.set({ autoSolve: v.autoSolve }));
});
