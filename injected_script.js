// Chạy trong MAIN world (ngữ cảnh của trang) để đọc được biến window.
(() => {
  'use strict';
  const SRC = 'edx-ivq-helper';
  if (window.__edxIvqInjected) return;
  window.__edxIvqInjected = true;

  const clone = (o) => {
    try {
      return JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'function' ? undefined : v)));
    } catch (_) {
      return null;
    }
  };

  function findConfig() {
    try {
      const direct = window.InVideoQuizXBlockV2 && window.InVideoQuizXBlockV2.config;
      if (direct) return direct;
      // Phòng khi nền tảng đổi tên biến: InVideoQuizXBlockV3, InVideoQuiz..., v.v.
      for (const k of Object.keys(window)) {
        if (/^InVideoQuiz/i.test(k) && window[k] && window[k].config) return window[k].config;
      }
    } catch (_) {}
    return null;
  }

  let lastSent = '';
  function publish(force) {
    const cfg = findConfig();
    if (!cfg) return false;
    const c = clone(cfg);
    if (!c) return false;
    const s = JSON.stringify(c);
    if (!force && s === lastSent) return true;
    lastSent = s;
    window.postMessage({ source: SRC, type: 'PAGE_CONFIG', config: c, href: location.href }, '*');
    return true;
  }

  function diag() {
    let keys = [];
    try { keys = Object.keys(window).filter((k) => /quiz|ivq|xblock|video/i.test(k)).slice(0, 30); } catch (_) {}
    window.postMessage({ source: SRC, type: 'PAGE_DIAG', keys, href: location.href }, '*');
  }

  // Trang có thể nạp XBlock trễ → thử lại tối đa ~60s
  let tries = 0;
  publish(false);
  const iv = setInterval(() => {
    tries++;
    if (publish(false) || tries > 60) { clearInterval(iv); return; }
    if (tries === 12) diag();
  }, 1000);

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== SRC) return;
    if (d.type === 'REQUEST_CONFIG') { if (!publish(true)) diag(); }
  });
})();
