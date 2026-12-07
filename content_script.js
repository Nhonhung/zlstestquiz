(() => {
  'use strict';
  if (window.__edxIvqHelperLoaded) return;
  window.__edxIvqHelperLoaded = true;

  const SRC = 'edx-ivq-helper';
  const IS_TOP = window === window.top;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (s) => {
    s = Math.max(0, Math.round(s));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const S = {
    autoSolve: true,
    entries: [],       // [{videoId, timeStops[]}]
    events: [],        // bus events gần đây
    scanToken: 0,
    video: null,
    currentStop: null,
    manual: [],
    pageRunning: false,
    pageToken: 0,
    pageManual: [],
    videoRunning: false,
    quizDone: 0,
    speed: 'keep',
    stopSeq: 0,
    stats: null,
  };

  // ───────────── Log / state ─────────────
  function log(level, msg, extra) {
    const entry = { t: Date.now(), level, msg, frame: IS_TOP ? 'top' : location.hostname };
    (console[level] || console.log)('[edX-IVQ]', msg, extra === undefined ? '' : extra);
    try { chrome.runtime.sendMessage({ type: 'LOG', entry }).catch(() => {}); } catch (_) {}
  }
  function setState(patch) {
    try { chrome.runtime.sendMessage({ type: 'STATE', patch }).catch(() => {}); } catch (_) {}
  }

  // ───────────── Cài đặt ─────────────
  chrome.storage.local.get({ autoSolve: true, speed: 'keep' }, (v) => { S.autoSolve = !!v.autoSolve; S.speed = String(v.speed); });
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.autoSolve) { S.autoSolve = !!ch.autoSolve.newValue; tick(); }
    if (ch.speed) S.speed = String(ch.speed.newValue);
  });

  // ───────────── DOM helpers ─────────────
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function isDisabled(el) {
    return !!(el.disabled || el.getAttribute('aria-disabled') === 'true' ||
      /(^|\s)(is-disabled|disabled)(\s|$)/.test(el.className || ''));
  }
  const labelOf = (e) =>
    [e.value, e.textContent, e.getAttribute('aria-label'), e.getAttribute('title')]
      .filter((x) => typeof x === 'string').join(' ').replace(/\s+/g, ' ').trim();
  const clickEl = (el) => {
    try { el.scrollIntoView({ block: 'center' }); } catch (_) {}
    el.click();
  };

  /** Poll tới khi fn() trả về giá trị truthy hoặc hết giờ. */
  async function waitFor(fn, timeout = 5000, interval = 200) {
    const end = Date.now() + timeout;
    for (;;) {
      let v = null;
      try { v = fn(); } catch (_) {}
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(interval);
    }
  }

  const ACTION_TAGS = 'button, a, input[type="button"], input[type="submit"], [role="button"]';

  /** Tìm nút theo class (ưu tiên) hoặc theo text. */
  function findAction(roots, classSels, rx, reject) {
    for (const root of roots) {
      if (!root) continue;
      const out = [];
      if (classSels.length) {
        root.querySelectorAll(classSels.join(',')).forEach((e) => {
          const b = e.matches(ACTION_TAGS) ? e : e.querySelector(ACTION_TAGS);
          if (b) out.push(b);
        });
      }
      root.querySelectorAll(ACTION_TAGS).forEach((e) => { if (rx.test(labelOf(e))) out.push(e); });
      const hit = out.find((e) => isVisible(e) && !(reject && reject.test(labelOf(e))));
      if (hit) return hit;
    }
    return null;
  }

  // ───────────── Bus giữa các frame (qua window.postMessage) ─────────────
  function sendBus(msg) {
    const data = { source: SRC, type: 'BUS_UP', msg };
    if (IS_TOP) handleUp(data);
    else window.parent.postMessage(data, '*');
  }
  function forwardDown(msg) {
    const data = { source: SRC, type: 'BUS_DOWN', msg };
    document.querySelectorAll('iframe, frame').forEach((f) => {
      try { f.contentWindow && f.contentWindow.postMessage(data, '*'); } catch (_) {}
    });
  }
  function handleUp(d) { deliver(d.msg); forwardDown(d.msg); }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.source !== SRC) return;
    if (d.type === 'PAGE_DIAG' && e.source === window) {
      if (d.keys && d.keys.length) log('info', `Biến liên quan trên trang: ${d.keys.join(', ')}`, d.href);
      return;
    }
    if (d.type === 'PAGE_CONFIG' && e.source === window) {
      sendBus({ type: 'CONFIG', config: d.config, href: d.href });
    } else if (d.type === 'BUS_UP') {
      if (IS_TOP) handleUp(d); else window.parent.postMessage(d, '*');
    } else if (d.type === 'BUS_DOWN' && e.source === window.parent) {
      deliver(d.msg); forwardDown(d.msg);
    }
  });

  function deliver(m) {
    if (m.type === 'CONFIG') return mergeConfig(m.config, m.href);
    if (m.type === 'REPORT') { if (IS_TOP) showReportOverlay(m.report); return; }
    if (m.type === 'QUIZ_DONE') S.quizDone++;
    S.events.push({ type: m.type, t: Date.now(), data: m });
    if (S.events.length > 100) S.events.shift();
    if (m.type === 'QUIZ_MANUAL') onManual(m);
  }

  async function waitEvent(types, since, timeout) {
    return waitFor(() => S.events.find((e) => types.includes(e.type) && e.t >= since), timeout, 150);
  }

  // ───────────── Config ─────────────
  const requestPageConfig = () => window.postMessage({ source: SRC, type: 'REQUEST_CONFIG' }, '*');

  /** Chấp nhận nhiều dạng config: {videoId, timeStops}, mảng, hoặc map videoId → {...}. */
  function extractEntries(cfg) {
    const out = [];
    const seen = new Set();
    const STOP_KEYS = ['timeStops', 'time_stops', 'timestops', 'stops', 'timestamps'];
    const ID_KEYS = ['videoId', 'video_id', 'videoID', 'id'];
    const toStops = (arr) => arr
      .map((x) => Number(x && typeof x === 'object' ? (x.time ?? x.timeStop ?? x.second ?? x.seconds ?? x.timestamp) : x))
      .filter((n) => Number.isFinite(n) && n > 0);

    (function walk(o, keyHint, depth) {
      if (!o || typeof o !== 'object' || depth > 6 || seen.has(o)) return;
      seen.add(o);
      const sk = STOP_KEYS.find((k) => Array.isArray(o[k]));
      if (sk) {
        const stops = toStops(o[sk]);
        const ik = ID_KEYS.find((k) => typeof o[k] === 'string' || typeof o[k] === 'number');
        const hint = keyHint && keyHint.length >= 6 && /\d/.test(keyHint) ? keyHint : null;
        if (stops.length) {
          out.push({
            videoId: ik ? String(o[ik]) : hint,
            timeStops: [...new Set(stops)].sort((a, b) => a - b),
          });
        }
      }
      for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === 'object') walk(v, Array.isArray(o) ? null : k, depth + 1);
      }
    })(cfg, null, 0);
    return out;
  }

  function mergeConfig(cfg, href) {
    const found = extractEntries(cfg);
    if (!found.length) return;
    const map = new Map(S.entries.map((e) => [e.videoId || `__${e.timeStops.join(',')}`, e]));
    for (const e of found) map.set(e.videoId || `__${e.timeStops.join(',')}`, e);
    S.entries = [...map.values()];
    log('info', `Đọc config: ${found.length} video, mốc: ${found.map((e) => e.timeStops.map(fmt).join(' ')).join(' | ')}`, href);
  }

  // ───────────── Video ─────────────
  function findVideo() {
    const vs = [...document.querySelectorAll('video')];
    if (!vs.length) return null;
    const vis = vs.filter(isVisible);
    const pool = vis.length ? vis : vs;
    return pool.sort((a, b) => (b.videoWidth * b.videoHeight || 0) - (a.videoWidth * a.videoHeight || 0))[0];
  }

  function videoTokens(video) {
    const t = [location.href, video.currentSrc || '', video.src || ''];
    for (let el = video, i = 0; el && i < 8; el = el.parentElement, i++) {
      t.push(el.id || '');
      for (const a of el.attributes || []) if (/^(data-|id$|src$)/i.test(a.name)) t.push(a.value);
    }
    return t.join(' ').toLowerCase();
  }

  function matchEntry(video) {
    const tokens = videoTokens(video);
    const hit = S.entries.find((e) => e.videoId && tokens.includes(e.videoId.toLowerCase()));
    if (hit) return hit;
    if (S.entries.length === 1) {
      log('warn', `Không đối chiếu được videoId "${S.entries[0].videoId}" với <video>; dùng config duy nhất (fallback).`);
      return S.entries[0];
    }
    return null;
  }

  async function seekAndPlay(video, t) {
    video.currentTime = Math.max(0, t);
    try { await video.play(); } catch (_) {
      video.muted = true;               // tránh chặn autoplay
      try { await video.play(); } catch (__) {}
    }
  }

  // ───────────── Báo cáo khi hoàn tất ─────────────
  function newStats(mode) {
    S.stats = { mode, t0: Date.now(), videos: 0, skipped: 0, quiz0: S.quizDone, solved: 0, wrong: [], worked: false };
  }

  const fmtDur = (sec) => (sec < 60 ? `${sec} giây` : `${Math.floor(sec / 60)} phút ${sec % 60} giây`);

  /** Gom số liệu, lưu cho popup, và gửi lên frame trên cùng để hiện bảng báo cáo trên trang. */
  function emitReport() {
    const st = S.stats;
    if (!st || !st.worked) return;
    st.worked = false;                                   // tránh báo trùng
    const manual = [...S.manual.map((t) => `Mốc video ${fmt(t)}`), ...S.pageManual];
    const r = {
      mode: st.mode,
      seconds: Math.round((Date.now() - st.t0) / 1000),
      videos: st.videos, skipped: st.skipped,
      quizVideo: S.quizDone - st.quiz0,
      solved: st.solved,
      wrong: st.wrong.slice(),
      manual,
      at: Date.now(),
    };
    log('info', `Hoàn tất • video ${r.videos} (bỏ qua ${r.skipped}) • quiz video ${r.quizVideo} • câu hỏi ${r.solved}` +
      ` • cần kiểm tra ${r.manual.length + r.wrong.length} • ${fmtDur(r.seconds)}`);
    setState({ status: 'done', detail: 'Hoàn tất — đã dừng', report: r, manual: S.manual, manualText: S.pageManual });
    sendBus({ type: 'REPORT', report: r });
  }

  function showReportOverlay(r) {
    const old = document.getElementById('zls-report-host');
    if (old) old.remove();
    const host = document.createElement('div');
    host.id = 'zls-report-host';
    host.style.cssText = 'all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .card{width:320px;font:13px/1.45 system-ui,sans-serif;color:#1f2430;background:#fff;border-radius:12px;
        box-shadow:0 8px 30px rgba(0,0,0,.28);overflow:hidden}
      .head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:#0b6bcb;color:#fff;font-weight:600}
      .x{border:0;background:none;color:#fff;font-size:16px;cursor:pointer}
      .body{padding:12px 14px}
      .row{display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px solid #eef0f4}
      .row b{font-weight:600}
      .ok{margin:10px 0 0;padding:8px 10px;border-radius:8px;background:#e4f6ec;color:#116b3a}
      .warn{margin:10px 0 0;padding:8px 10px;border-radius:8px;background:#fff4db;color:#7a5200}
      .warn ul{margin:4px 0 0;padding-left:18px;max-height:120px;overflow:auto}
      .note{margin-top:8px;font-size:11px;color:#6b7280}`;
    const card = document.createElement('div');
    card.className = 'card';
    const add = (tag, cls, text, parent) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      (parent || card).appendChild(e);
      return e;
    };
    const head = add('div', 'head');
    add('span', '', 'ZLS quiz helper — Báo cáo', head);
    add('button', 'x', '✕', head).onclick = () => host.remove();
    const body = add('div', 'body');
    const row = (k, v) => { const e = add('div', 'row', undefined, body); add('span', '', k, e); add('b', '', String(v), e); };

    const modeName = { video: 'Quét video', page: 'Giải câu hỏi trên trang', auto: 'Tự động (video → câu hỏi)' }[r.mode] || r.mode;
    row('Chế độ', modeName);
    if (r.mode !== 'page') row('Video', r.videos + (r.skipped ? ` (bỏ qua ${r.skipped} đã xem)` : ''));
    if (r.mode !== 'page') row('Quiz trong video đã giải', r.quizVideo);
    if (r.mode !== 'video') row('Câu hỏi đã giải', r.solved);
    row('Thời gian', fmtDur(r.seconds));
    if (r.wrong.length) row('Có thể bị chấm sai', r.wrong.length);

    const need = [...r.manual, ...r.wrong.map((w) => `${w} (có thể sai)`)];
    if (need.length) {
      const w = add('div', 'warn', 'Cần bạn kiểm tra / tự xử lý:', body);
      const ul = add('ul', '', undefined, w);
      need.slice(0, 30).forEach((t) => add('li', '', t, ul));
    } else {
      add('div', 'ok', '✔ Hoàn tất, không có mục nào cần xử lý thủ công.', body);
    }
    add('div', 'note', 'Extension đã dừng. Bấm lại trong popup nếu muốn chạy tiếp.', body);
    root.append(style, card);
    document.documentElement.appendChild(host);
  }

  // ───────────── Quét video ─────────────
  const PLAY_SEL = '.vjs-big-play-button, .video_control.play, .play-overlay, [class*="big-play"], [aria-label*="Play" i], [aria-label*="Phát" i], [title*="Phát" i], [title*="Play" i]';

  const allVideos = () => [...document.querySelectorAll('video')]
    .filter((v) => v.currentSrc || v.src || v.querySelector('source') || v.readyState > 0);

  const quizOpenNow = () => {
    const last = [...S.events].reverse().find((e) => ['QUIZ_APPEARED', 'QUIZ_GONE', 'QUIZ_DONE'].includes(e.type));
    return !!last && last.type === 'QUIZ_APPEARED';
  };

  function applySpeed(video) {
    const sp = Number(S.speed);
    if (S.speed !== 'keep' && sp > 0 && Math.abs(video.playbackRate - sp) > 0.01) {
      try { video.playbackRate = sp; } catch (_) {}
    }
  }

  /** Phát video; nếu trình duyệt chặn autoplay thì tắt tiếng, rồi thử bấm nút play của player. */
  async function ensurePlaying(video) {
    if (!video.paused && !video.ended) return true;
    try { await video.play(); return true; } catch (_) {}
    video.muted = true;
    try { await video.play(); return true; } catch (_) {}
    const btn = [...document.querySelectorAll(PLAY_SEL)].find((e) => isVisible(e) && !/pause|tạm dừng/i.test(labelOf(e)));
    if (btn) { clickEl(btn); await sleep(600); }
    return !video.paused;
  }

  /** Chờ video chạy hết; xử lý đứng hình, bị pause, quiz đang mở. */
  async function waitVideoEnd(video, token) {
    let lastT = video.currentTime, lastMove = Date.now();
    while (token === S.scanToken && video.isConnected) {
      if (video.ended || (video.duration > 0 && video.currentTime >= video.duration - 0.3)) return true;
      applySpeed(video);
      if (quizOpenNow()) {
        lastMove = Date.now();                 // quiz đang mở: video bị pause là bình thường
      } else {
        if (video.paused) await ensurePlaying(video);
        if (Math.abs(video.currentTime - lastT) > 0.2) { lastT = video.currentTime; lastMove = Date.now(); }
        else if (Date.now() - lastMove > 15000) {
          log('warn', `Video đứng ở ${fmt(video.currentTime)} → thử phát lại`);
          try { video.currentTime = video.currentTime + 0.5; } catch (_) {}
          await ensurePlaying(video);
          lastMove = Date.now();
        }
      }
      setState({ detail: `Đang phát ${fmt(video.currentTime)} / ${fmt(video.duration || 0)} • quiz xong: ${S.quizDone}` });
      await sleep(1000);
    }
    return false;
  }

  /** Video có danh sách mốc quiz: nhảy tới từng mốc rồi chờ quiz xử lý xong. */
  async function scanStops(video, entry, token) {
    const stops = entry.timeStops;
    log('info', `Video ${entry.videoId || '(không rõ id)'} • ${stops.length} mốc quiz`);
    setState({ stops, done: [] });
    const done = [];
    for (let i = 0; i < stops.length; i++) {
      if (token !== S.scanToken) return;
      const stop = stops[i];
      S.currentStop = stop;
      setState({ status: 'scanning', detail: `Mốc ${i + 1}/${stops.length} (${fmt(stop)})` });

      const since = Date.now();
      log('info', `Nhảy tới ${fmt(stop - 1)} (mốc quiz ${fmt(stop)})`);
      applySpeed(video);
      await seekAndPlay(video, stop - 1);

      const appeared = await waitEvent(['QUIZ_APPEARED'], since, 25000);
      if (!appeared) {
        log('warn', `Không thấy quiz tại mốc ${fmt(stop)} (${stop}s) — có thể đã làm rồi, bỏ qua.`);
        continue;
      }
      const ended = await waitEvent(['QUIZ_DONE', 'QUIZ_GONE'], appeared.t, 10 * 60 * 1000);
      if (!ended) log('warn', `Quiz tại mốc ${fmt(stop)} chưa đóng sau 10 phút, chuyển mốc tiếp theo.`);
      done.push(stop);
      setState({ done });
      await sleep(800);
    }
    S.currentStop = null;
  }

  async function processVideo(video, token) {
    await waitFor(() => (isFinite(video.duration) && video.duration > 0 ? true : null), 8000);
    if (video.ended || (video.duration > 0 && video.currentTime >= video.duration - 0.5)) {
      log('info', 'Video này đã xem hết → bỏ qua.');
      if (S.stats) S.stats.skipped++;
      return;
    }
    const entries = await waitFor(() => (S.entries.length ? S.entries : null), 6000);
    const entry = entries ? matchEntry(video) : null;
    if (entry) {
      await scanStops(video, entry, token);
    } else if (entries) {
      log('warn', `Video ID không khớp config (${entries.map((e) => e.videoId).join(', ')}) → chỉ phát và giải quiz khi hiện ra.`);
    } else {
      log('info', 'Video không có InVideoQuizXBlockV2.config → phát đến hết, quiz hiện lúc nào giải lúc đó.');
    }
    if (token !== S.scanToken) return;
    await ensurePlaying(video);
    await waitVideoEnd(video, token);
  }

  async function runScan(inAuto) {
    const token = ++S.scanToken;
    requestPageConfig();
    const videos = await waitFor(() => { const v = allVideos(); return v.length ? v : null; }, 8000);
    if (!videos) return;                         // frame này không có video
    if (!inAuto) { newStats('video'); S.manual = []; S.pageManual = []; }
    S.stats.worked = true;
    S.stats.videos = videos.length;
    S.videoRunning = true;
    setState({ status: 'scanning', detail: `Đang xử lý ${videos.length} video...`, manual: [], manualText: [], report: null });
    try {
      for (let i = 0; i < videos.length && token === S.scanToken; i++) {
        S.video = videos[i];
        log('info', `Video ${i + 1}/${videos.length}`);
        await processVideo(videos[i], token);
      }
      if (token === S.scanToken && !inAuto) emitReport();
    } catch (e) {
      log('error', 'Lỗi chế độ video: ' + (e && e.message));
    } finally {
      if (token === S.scanToken) S.videoRunning = false;
    }
  }

  /** Tự động: video (nếu có) → giải câu hỏi trên trang → báo cáo rồi dừng. */
  async function runAuto() {
    const seq = S.stopSeq;
    newStats('auto');
    S.manual = []; S.pageManual = [];
    const has = await waitFor(() => (allVideos().length ? true : null), 3000);
    if (has) await runScan(true);
    if (seq !== S.stopSeq) return;
    await runPageSolve(true);
    if (seq === S.stopSeq) emitReport();
  }

  function onManual(m) {
    const v = S.video || findVideo();
    if (!v) return;
    const t = S.currentStop ?? v.currentTime;
    if (!S.manual.includes(t)) S.manual.push(t);
    log('warn', `⚠ MỐC ${fmt(t)} (${Math.round(t)}s) cần xử lý thủ công: ${m.reason}`);
    setState({ manual: S.manual });
  }

  // ───────────── Quiz solver ─────────────
  const QUIZ_SELECTORS = ['.in-video-quiz-wrapper', '.quiz-container', '[class*="ivq"]'];
  const INPUT_SEL = 'input[type="radio"], input[type="checkbox"]';
  const SHOW_SEL = ['.action-show-answer', '.show-answer', 'button.show', '[class*="show-answer"]'];
  const SUBMIT_SEL = ['.submit', '.check-button', 'button.submit', '.action-submit', 'button[type="submit"]'];
  const CONTINUE_SEL = ['.continue-video', '.action-continue', '[class*="continue-video"]'];
  const CORRECT_SEL = ['.choice-correct', '.choicegroup_correct', '.status.correct', '.correct', '.ivq-correct',
    '[data-correct="true"]', '[class*="correct"]'].join(',');

  const SHOW_RX = /^\s*(show\s*answer|xem\s*đáp\s*án)/i;
  const HIDE_RX = /hide|ẩn\s*đáp/i;
  const SUBMIT_RX = /^\s*(submit|check|gửi|nộp|kiểm\s*tra)\b/i;
  const NEXT_RX = /^\s*(continue|tiếp\s*tục|tiếp\s*theo|câu\s*(hỏi\s*)?(tiếp|sau)|next(\s*question)?)\b/i;

  const hasQuizContent = (el) =>
    el.querySelector(INPUT_SEL + ', ' + SHOW_SEL.join(',') + ', ' + CONTINUE_SEL.join(','));

  function findQuizContainer() {
    for (const sel of QUIZ_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && hasQuizContent(el)) return el;
      }
    }
    return null;
  }

  const isCorrectMark = (el) =>
    el.dataset?.correct === 'true' ||
    [...el.classList].some((c) => /(^|[-_])correct$/i.test(c));   // "incorrect" không khớp

  function inputsFor(el, container) {
    const all = [...container.querySelectorAll(INPUT_SEL)];
    const found = new Set();
    if (el.matches(INPUT_SEL)) found.add(el);
    el.querySelectorAll(INPUT_SEL).forEach((i) => found.add(i));
    const lab = el.closest('label');
    if (lab) lab.querySelectorAll(INPUT_SEL).forEach((i) => found.add(i));
    const forId = el.getAttribute('for');
    if (forId) {
      const i = container.querySelector('#' + CSS.escape(forId));
      if (i && i.matches(INPUT_SEL)) found.add(i);
    }
    if (!found.size) {
      const row = el.closest('.choice, li, .field, .answer-option');
      if (row) row.querySelectorAll(INPUT_SEL).forEach((i) => found.add(i));
    }
    return [...found].filter((i) => all.includes(i));
  }

  function getCorrectInputs(container) {
    const set = new Set();
    container.querySelectorAll(CORRECT_SEL).forEach((el) => {
      if (isCorrectMark(el)) inputsFor(el, container).forEach((i) => set.add(i));
    });
    const arr = [...set];
    const total = container.querySelectorAll(INPUT_SEL).length;
    if (arr.length && total > 1 && arr.length === total) return [];   // mơ hồ (vd. cả form được đánh dấu)
    return arr;
  }

  const emitManual = (reason) => {
    log('warn', `Quiz cần xử lý thủ công: ${reason}`);
    sendBus({ type: 'QUIZ_MANUAL', reason });
  };

  async function solve(container) {
    log('info', 'Phát hiện quiz, bắt đầu tự giải...');
    const roots = [container, document];

    // 1) Show Answer
    let correct = getCorrectInputs(container);
    if (!correct.length) {
      const showBtn = await waitFor(() => findAction(roots, SHOW_SEL, SHOW_RX, HIDE_RX), 3500);
      if (!showBtn || isDisabled(showBtn)) {
        return emitManual('nút "Show Answer" bị ẩn/khóa bởi giảng viên');
      }
      clickEl(showBtn);
      correct = await waitFor(() => { const c = getCorrectInputs(container); return c.length ? c : null; }, 7000);
      if (!correct) return emitManual('đã bấm Show Answer nhưng không nhận diện được đáp án đúng');
    }

    // 2) Chọn đáp án
    correct.forEach((i) => { if (!i.disabled && !i.checked) clickEl(i); });
    container.querySelectorAll('input[type="checkbox"]').forEach((i) => {
      if (i.checked && !i.disabled && !correct.includes(i)) clickEl(i);
    });
    log('info', `Đã chọn ${correct.length} đáp án đúng.`);
    await sleep(300);

    // 3) Submit / Check
    const submit = await waitFor(() => {
      const b = findAction(roots, SUBMIT_SEL, SUBMIT_RX);
      return b && !isDisabled(b) ? b : null;
    }, 5000);
    if (!submit) return emitManual('không tìm thấy nút Submit/Check (hoặc đang bị khóa)');
    clickEl(submit);

    // 4) Chờ phản hồi → Continue
    const cont = await waitFor(
      () => findAction(roots, CONTINUE_SEL, NEXT_RX), 10000);
    if (!cont) {
      log('warn', 'Không thấy nút Continue sau khi Submit (có thể trả lời sai hoặc mạng chậm).');
      return emitManual('không thấy nút Continue sau Submit');
    }
    await sleep(400);
    clickEl(cont);
    log('info', 'Đã bấm Continue ✔');
    sendBus({ type: 'QUIZ_DONE' });
  }

  // ───────────── MutationObserver ─────────────
  let present = false, armed = true, solving = false;

  function genericQuiz() {
    return problemContainers().find((el) =>
      el.closest('[role="dialog"], [aria-modal="true"], .modal, [class*="overlay"], [class*="popup"], [class*="ivq"]')) || null;
  }

  /** Quiz hiện trong video theo kiểu "overlay" (không phải IVQ XBlock): giải rồi bấm Tiếp tục. */
  async function solveGeneric(el) {
    log('info', 'Phát hiện quiz dạng overlay trong video, tự giải...');
    const r = await solveProblem(el);
    if (r === 'manual') { sendBus({ type: 'QUIZ_MANUAL', reason: 'quiz trong video không tự giải được' }); return; }
    const cont = await waitFor(() => findAction([el, document], CONTINUE_SEL, NEXT_RX), 6000);
    if (cont) { await sleep(400); clickEl(cont); log('info', 'Đã bấm Tiếp tục ✔'); }
    sendBus({ type: 'QUIZ_DONE' });
  }

  function tick() {
    if (solving || S.pageRunning) return;
    let container = findQuizContainer(), kind = 'ivq';
    if (!container && S.videoRunning) { container = genericQuiz(); kind = 'generic'; }
    if (container) {
      if (!present) { present = true; sendBus({ type: 'QUIZ_APPEARED' }); }
      if (armed && S.autoSolve) {
        armed = false;
        solving = true;
        (kind === 'ivq' ? solve(container) : solveGeneric(container))
          .catch((e) => log('error', 'Lỗi khi giải quiz: ' + (e && e.message)))
          .finally(() => { solving = false; });
      }
    } else {
      if (present) { present = false; sendBus({ type: 'QUIZ_GONE' }); }
      armed = true;
    }
  }

  let debounce;
  new MutationObserver(() => { clearTimeout(debounce); debounce = setTimeout(tick, 250); })
    .observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'],
    });
  setInterval(tick, 1500);   // dự phòng khi observer bỏ lỡ


  // ───────────── Chế độ trang câu hỏi (không video) ─────────────
  const attempts = new WeakMap();

  const norm = (str) => String(str || '').normalize('NFC').toLowerCase()
    .replace(/^\s*[a-d]\s*[).]\s+/i, '')
    .replace(/[“”"'«»‘’.;,:]/g, '').replace(/\s+/g, ' ').trim();

  const hasSubmit = (el) => [...el.querySelectorAll(ACTION_TAGS)].some((b) => SUBMIT_RX.test(labelOf(b)));

  /** Mỗi câu hỏi = tổ tiên thấp nhất của một ô chọn mà có nút Gửi/Submit (không phụ thuộc class). */
  function problemContainers() {
    const set = new Set();
    document.querySelectorAll(INPUT_SEL).forEach((inp) => {
      for (let el = inp.parentElement, n = 0; el && el !== document.body && n < 12; el = el.parentElement, n++) {
        if (hasSubmit(el)) { set.add(el); return; }
      }
    });
    return [...set].filter(isVisible);
  }

  function isProblemDone(p) {
    const t = p.innerText || '';
    const m = t.match(/đạt\s*(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*điểm/i);
    if (m) return m[1] === m[2];
    return /trả\s*lời\s*đúng/i.test(t);
  }

  const hasExplanation = (p) => /đáp\s*án\s*đúng\s*[:：]|giải\s*thích/i.test(p.innerText || '');

  function labelTextFor(inp, p) {
    let l = null;
    if (inp.id) { try { l = p.querySelector(`label[for="${CSS.escape(inp.id)}"]`); } catch (_) {} }
    l = l || inp.closest('label');
    return l ? l.textContent : (inp.parentElement ? inp.parentElement.textContent : '');
  }

  // BEGIN-PURE
  const wordSet = (str) => new Set(norm(str).split(' ').filter(Boolean));

  /** Độ giống giữa hai đoạn text (0..1): trùng khớp, chứa nhau, hoặc tỉ lệ từ chung. */
  function sim(a, b) {
    const na = norm(a), nb = norm(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const A = wordSet(a), B = wordSet(b);
    let inter = 0;
    A.forEach((w) => { if (B.has(w)) inter++; });
    const jac = inter / ((A.size + B.size - inter) || 1);
    const contain = (na.includes(nb) || nb.includes(na)) ? 0.85 : 0;
    return Math.max(jac, contain);
  }

  /**
   * Từ text của câu hỏi (có phần Giải thích) và nhãn các lựa chọn → chỉ số đáp án đúng.
   * 1) khớp chính xác với “Đáp án đúng: “...””; 2) khớp gần đúng; 3) loại trừ bằng
   *    danh sách “Vì sao các phương án khác chưa đúng”.
   */
  function chooseIndexes(text, labels, multi) {
    if (!labels.length) return [];
    const t = String(text || '').replace(/\u00a0/g, ' ');
    const m = t.match(/(?:đáp\s*án\s*đúng(?:\s*là)?|correct\s*answers?(?:\s*is)?)\s*[:：]\s*([^\n]*)/i);
    if (!m) return [];

    let rest = m[1].trim();
    const correct = [];
    for (;;) {
      const q = rest.match(/^(?:,|;|và|and)?\s*[“"«]([^”"»]+)[”"»]/i);
      if (!q) break;
      correct.push(q[1]);
      rest = rest.slice(q[0].length);
    }
    if (!correct.length) {                       // đáp án không đặt trong ngoặc kép
      const first = m[1].split(/(?<=[”"»\p{L}\p{N}])\.\s+(?=\p{Lu})/u)[0];
      correct.push(first);
      const parts = first.split(/\s*[,;]\s*|\s+và\s+/i).filter(Boolean);
      if (parts.length > 1) correct.push(...parts);
    }

    const wrong = [];
    const wi = t.search(/phương\s*án\s*khác/i);
    if (wi >= 0) {
      for (const line of t.slice(wi).split('\n').slice(1)) {
        if (/^\s*(xem\s*lại|nguồn)/i.test(line)) break;
        const w = line.match(/^[\s•·\-–*●▪]*[“"«]([^”"»]+)[”"»]/);
        if (w) wrong.push(w[1]);
      }
    }

    const sC = labels.map((l) => Math.max(0, ...correct.map((q) => sim(l, q))));
    const sW = labels.map((l) => Math.max(0, ...wrong.map((q) => sim(l, q))));
    let idx = [];
    labels.forEach((_, k) => { if (sC[k] === 1) idx.push(k); });
    if (!idx.length) {
      const best = Math.max(...sC);
      if (best >= 0.5) labels.forEach((_, k) => { if (sC[k] >= best - 0.02 && sC[k] > sW[k]) idx.push(k); });
    }
    if (!idx.length && wrong.length) {
      const wrongSet = new Set();
      wrong.forEach((q) => {
        let bk = -1, bs = 0;
        labels.forEach((l, k) => { const sc = sim(l, q); if (sc > bs) { bs = sc; bk = k; } });
        if (bk >= 0 && bs >= 0.6) wrongSet.add(bk);
      });
      const rem = labels.map((_, k) => k).filter((k) => !wrongSet.has(k));
      if (wrongSet.size && rem.length && (multi || rem.length === 1)) idx = rem;
    }
    if (!multi && idx.length > 1) {
      idx = [idx.reduce((a, b) => ((sC[b] - sW[b]) > (sC[a] - sW[a]) ? b : a))];
    }
    if (idx.length === labels.length && labels.length > 1) return [];   // mơ hồ
    return idx;
  }
  // END-PURE

  function answerFromExplanation(p) {
    const ins = [...p.querySelectorAll(INPUT_SEL)];
    if (!ins.length) return [];
    const labels = ins.map((i) => labelTextFor(i, p));
    const idx = chooseIndexes(p.innerText || '', labels, ins.some((i) => i.type === 'checkbox'));
    return idx.map((k) => ins[k]);
  }

  function pageManual(head, reason) {
    S.pageManual.push(head);
    log('warn', `⚠ ${head}: ${reason} → cần xử lý thủ công`);
    setState({ manualText: S.pageManual.slice() });
    return 'manual';
  }

  async function solveProblem(p) {
    const head = ((p.innerText || '').match(/Câu\s*hỏi\s*#\w+/i) || ['Câu hỏi'])[0];
    try { p.scrollIntoView({ block: 'center' }); } catch (_) {}
    await sleep(300);
    const checked = () => [...p.querySelectorAll(INPUT_SEL)].filter((i) => i.checked);

    // 1) Xem đáp án (chỉ bấm một lần vì nút này có thể là công tắc bật/tắt)
    if (!hasExplanation(p)) {
      const sb = findAction([p], SHOW_SEL, SHOW_RX, HIDE_RX);
      if (sb && !isDisabled(sb)) {
        clickEl(sb);
        await waitFor(() => hasExplanation(p) || checked().length || getCorrectInputs(p).length, 7000);
        await sleep(300);
      } else if (!checked().length) {
        return pageManual(head, 'nút "Xem đáp án" bị ẩn/khóa');
      }
    }

    // 2) Xác định đáp án: ưu tiên phần giải thích → class đánh dấu đúng → ô đã được tích sẵn
    let target = answerFromExplanation(p);
    if (!target.length) target = getCorrectInputs(p);
    if (!target.length) target = checked();
    if (!target.length) return pageManual(head, 'không xác định được đáp án đúng');

    target.forEach((i) => { if (!i.disabled && !i.checked) clickEl(i); });
    p.querySelectorAll('input[type="checkbox"]').forEach((i) => {
      if (i.checked && !i.disabled && !target.includes(i)) clickEl(i);
    });
    log('info', `${head}: chọn "${target.map((i) => norm(labelTextFor(i, p))).join('", "')}"`);
    await sleep(300);

    // 3) Gửi
    const sub = await waitFor(() => {
      const b = findAction([p], SUBMIT_SEL, SUBMIT_RX);
      return b && !isDisabled(b) ? b : null;
    }, 6000);
    if (!sub) return pageManual(head, 'nút "Gửi" không bấm được');
    clickEl(sub);

    const ok = await waitFor(() => {
      const after = ((p.nextElementSibling && p.nextElementSibling.innerText) || '').slice(0, 80);
      return isProblemDone(p) || /trả\s*lời\s*(đúng|sai)/i.test(after) || !sub.isConnected || isDisabled(sub);
    }, 10000);
    if (!ok) { log('warn', `${head}: chưa thấy phản hồi sau khi Gửi.`); return 'noresp'; }
    if (/trả\s*lời\s*sai|incorrect/i.test(p.innerText || '')) {
      log('warn', `${head}: bị chấm sai?`);
      if (S.stats) S.stats.wrong.push(head);
    }
    else log('info', `${head}: xong ✔`);
    return 'done';
  }

  /** Tìm ô số thứ tự câu hỏi (lưới 1..27) chưa tô màu. */
  function nextNavItem() {
    let leafs = [...document.querySelectorAll('a, button, li, div, span')].filter((e) => {
      if (!/^\d{1,3}$/.test((e.textContent || '').trim()) || !isVisible(e)) return false;
      const r = e.getBoundingClientRect();
      return r.width >= 18 && r.width <= 90 && r.height >= 18 && r.height <= 90;
    });
    leafs = leafs.filter((e) => !leafs.some((o) => o !== e && e.contains(o)));
    let best = [];
    for (let depth = 1; depth <= 2; depth++) {
      const groups = new Map();
      leafs.forEach((e) => {
        let a = e;
        for (let i = 0; i < depth && a.parentElement; i++) a = a.parentElement;
        if (!groups.has(a)) groups.set(a, []);
        groups.get(a).push(e);
      });
      groups.forEach((g) => { if (g.length > best.length) best = g; });
    }
    if (best.length < 5) return null;
    best.sort((a, b) => Number(a.textContent.trim()) - Number(b.textContent.trim()));
    const filled = (e) => {
      for (let el = e, i = 0; el && i < 2; el = el.parentElement, i++) {
        const n = (getComputedStyle(el).backgroundColor.match(/[\d.]+/g) || []).map(Number);
        if (n.length >= 3) {
          const a = n.length > 3 ? n[3] : 1;
          if (a > 0.3 && !(n[0] > 235 && n[1] > 235 && n[2] > 235)) return true;
        }
      }
      return false;
    };
    return best.find((e) => !filled(e)) || null;
  }

  async function runPageSolve(inAuto) {
    const token = ++S.pageToken;
    const first = await waitFor(() => (problemContainers().length ? true : null), 8000);
    if (!first) return;                         // frame này không có câu hỏi
    if (!inAuto) { newStats('page'); S.pageManual = []; }
    S.stats.worked = true;
    S.pageRunning = true;
    setState({ status: 'scanning', detail: 'Đang giải câu hỏi...', manualText: [], report: null });
    log('info', 'Chế độ trang câu hỏi: bắt đầu.');

    let solved = 0, idle = 0, nextClicks = 0;
    const navTries = new Map();
    try {
      while (token === S.pageToken) {
        const p = problemContainers().find((el) => !isProblemDone(el) && (attempts.get(el) || 0) < 2);
        if (p) {
          idle = 0;
          const r = await solveProblem(p);
          attempts.set(p, r === 'manual' ? 2 : (attempts.get(p) || 0) + 1);
          if (r === 'done') { solved++; S.stats.solved++; }
          if (r === 'manual') {
            setState({ detail: 'Câu này cần bạn tự chọn đáp án và Gửi — đang chờ (tối đa 5 phút)...' });
            await waitFor(() => (token !== S.pageToken || isProblemDone(p) ? true : null), 5 * 60 * 1000, 1000);
            if (token !== S.pageToken) break;
          }
          setState({ detail: `Đã giải ${solved} câu...` });
          await sleep(900);
          continue;
        }

        // Hết câu chưa làm → thử nút "Câu tiếp theo", rồi ô số kế tiếp, rồi cuộn xuống tải thêm
        const nb = nextClicks < 60 ? findAction([document], [], NEXT_RX) : null;
        if (nb && !isDisabled(nb)) {
          nextClicks++;
          log('info', `Bấm "${labelOf(nb).slice(0, 30)}"`);
          clickEl(nb); await sleep(1800); idle = 0; continue;
        }
        const it = nextNavItem();
        if (it) {
          const n = Number(it.textContent.trim());
          const c = (navTries.get(n) || 0) + 1;
          navTries.set(n, c);
          if (c <= 3) {
            log('info', `Chuyển tới câu số ${n}`);
            clickEl(it); await sleep(1800); idle = 0; continue;
          }
        }
        window.scrollTo({ top: document.documentElement.scrollHeight });
        await sleep(1500);
        if (++idle >= 4) break;
      }
    } catch (e) {
      log('error', 'Lỗi chế độ trang câu hỏi: ' + (e && e.message));
    } finally {
      if (token === S.pageToken) {
        S.pageRunning = false;
        if (!inAuto) emitReport();
      }
    }
  }

  // ───────────── Nhận lệnh từ popup ─────────────
  chrome.runtime.onMessage.addListener((m, _s, send) => {
    if (!m) return;
    if (m.type === 'SCAN') { runScan(); send({ ok: true, top: IS_TOP }); }
    else if (m.type === 'PAGE_SOLVE') { runPageSolve(); send({ ok: true, top: IS_TOP }); }
    else if (m.type === 'AUTO') { runAuto(); send({ ok: true, top: IS_TOP }); }
    else if (m.type === 'STOP') {
      S.scanToken++; S.pageToken++; S.stopSeq++; S.pageRunning = false; S.videoRunning = false;
      send({ ok: true });
    }
  });

  tick();
})();
