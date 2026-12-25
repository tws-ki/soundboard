(function () {
  const HUES = [350, 18, 42, 150, 182, 212, 258, 300, 330, 8, 95, 168, 198, 230, 280, 320];
  const SWATCHES = [350, 18, 42, 95, 150, 182, 212, 258, 300, 330];
  const MAX_DECODE = 30 * 1024 * 1024; // grössere Dateien laufen über den normalen Player
  const $ = (id) => document.getElementById(id);
  const grid = $('grid');
  const statusEl = $('status');
  const stopBtn = $('stopBtn');
  const editBtn = $('editBtn');
  const fileInput = $('fileInput');
  const boardBtn = $('boardBtn');

  const pads = [];
  let current = null;   // Index des laufenden Felds
  let playInfo = null;  // { start, end, len, t0 }
  let editing = false;
  let targetIndex = null;
  let raf = null;
  let ctx = null;

  // ---------- Einstellungen und Speicher (bleibt auf dem Gerät) ----------
  function prefGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function prefSet(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }

  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('soundboard', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('pads', { keyPath: 'i' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  function tx(mode, fn) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const t = db.transaction('pads', mode);
      const out = {};
      fn(t.objectStore('pads'), out);
      t.oncomplete = () => resolve(out.v);
      t.onerror = t.onabort = () => reject(t.error);
    }));
  }
  // Mehrere Boards: Board-Nummer * 16 + Feld ergibt den Schlüssel im Speicher.
  // Zeile -1 enthält die Liste der Boards.
  let boards = [{ id: 0, name: 'Board 1' }];
  let cur = 0, nextId = 1, loadToken = 0;
  function key(i) { return cur * 16 + i; }
  function curBoard() { return boards.find((b) => b.id === cur) || boards[0]; }
  function saveBoards() { tx('readwrite', (st) => { st.put({ i: -1, boards, cur, nextId }); }).catch(() => {}); }

  function meta(s) { return { file: s.file, type: s.type, name: s.name, emoji: s.emoji, hue: s.hue, start: s.start, end: s.end }; }
  function dbDel(i) { tx('readwrite', (st) => { st.delete(i); }).catch(() => {}); }
  function dbMeta(i) {
    const s = pads[i].s;
    if (!s) return;
    const m = meta(s), k = key(i);
    tx('readwrite', (st) => {
      st.get(k).onsuccess = (e) => { const row = e.target.result; if (row) st.put(Object.assign(row, m)); };
    }).catch(() => {});
  }
  function dbSwap(a, b) {
    tx('readwrite', (st) => {
      st.get(a).onsuccess = (ea) => {
        st.get(b).onsuccess = (eb) => {
          const ra = ea.target.result, rb = eb.target.result;
          st.delete(a); st.delete(b);
          if (ra) { ra.i = b; st.put(ra); }
          if (rb) { rb.i = a; st.put(rb); }
        };
      };
    }).catch(() => {});
  }
  function readBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
  }

  // ---------- Audio ----------
  // Auf dem iPhone auch bei Stummschalter abspielen (wie ein normaler Player)
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}

  function getCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) ctx = new AC();
    }
    return ctx;
  }
  // Audio schon bei der ersten Berührung aufwecken, damit das erste Feld sofort reagiert
  document.addEventListener('pointerdown', () => {
    const c = getCtx();
    if (c && c.state !== 'running') c.resume().catch(() => {});
  }, true);

  function decode(c, data) {
    return new Promise((resolve, reject) => {
      try {
        const p = c.decodeAudioData(data, resolve, reject);
        if (p && p.catch) p.catch(reject);
      } catch (e) { reject(e); }
    });
  }

  function setStatus(text, on) {
    statusEl.textContent = text;
    statusEl.classList.toggle('on', !!on);
  }
  function idleStatus() {
    setStatus(editing ? 'Antippen: bearbeiten · Ziehen: verschieben' : 'Bereit', false);
  }

  function baseName(file) { return file.replace(/\.[^.]+$/, ''); }
  function ext(file) { const m = /\.([^.]+)$/.exec(file); return m ? m[1].toLowerCase() : '?'; }

  function newSound(file, type) {
    return { file, type: type || '', name: baseName(file), emoji: '', hue: null, start: 0, end: null,
      buffer: null, audio: null, url: null, mode: null, dur: 0, peaks: null, unsaved: false };
  }
  function fromRow(row) {
    const s = newSound(row.file || row.name, row.type);
    if (row.file) { // Zeilen der ersten App-Fassung haben nur den Dateinamen
      s.name = row.name || s.name;
      s.emoji = row.emoji || '';
      s.hue = typeof row.hue === 'number' ? row.hue : null;
      s.start = row.start || 0;
      s.end = typeof row.end === 'number' ? row.end : null;
    }
    return s;
  }
  function dispose(s) {
    if (s.audio) { try { s.audio.pause(); } catch (e) {} }
    if (s.url) URL.revokeObjectURL(s.url);
    s.url = null; s.audio = null; s.buffer = null; s.peaks = null;
  }
  function indexOf(s) { return pads.findIndex((p) => p.s === s); }

  // Fallback für Formate/Grössen, die sich nicht vorab dekodieren lassen
  function loadElement(s, data) {
    return new Promise((resolve) => {
      let done = false;
      const audio = new Audio();
      const ok = () => {
        if (done) return; done = true;
        s.mode = 'el';
        s.dur = isFinite(audio.duration) ? audio.duration : 0;
        resolve();
      };
      const bad = () => {
        if (done) {
          if (current !== null && pads[current].s === s) { finish(); setStatus('Abspielen fehlgeschlagen', false); }
          return;
        }
        done = true; s.mode = 'fail'; resolve();
      };
      try {
        s.url = URL.createObjectURL(new Blob([data], { type: s.type }));
        audio.preload = 'auto';
        audio.setAttribute('playsinline', '');
        audio.addEventListener('loadedmetadata', ok);
        audio.addEventListener('canplay', ok);
        audio.addEventListener('error', bad);
        audio.addEventListener('durationchange', () => { if (isFinite(audio.duration)) s.dur = audio.duration; });
        audio.addEventListener('ended', () => { if (current !== null && pads[current].s === s) finish(); });
        audio.src = s.url;
        audio.load();
        s.audio = audio;
        setTimeout(ok, 4000); // iOS meldet sich teils erst nach der ersten Berührung
      } catch (e) { bad(); }
    });
  }

  // Sound auf ein Feld legen und sofort abspielbereit machen
  async function loadSound(i, s, data, isNew) {
    pads[i].s = s;
    render(i);
    if (isNew) {
      setStatus('Lade: ' + s.name + ' …', false);
      tx('readwrite', (st) => { st.put(Object.assign({ i: key(i), data }, meta(s))); })
        .catch(() => { s.unsaved = true; setStatus('Sound läuft, wird aber nicht gespeichert', false); });
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }
    const c = getCtx();
    if (c && data.byteLength <= MAX_DECODE) {
      try {
        s.buffer = await decode(c, data.slice(0));
        s.dur = s.buffer.duration;
        s.mode = 'buf';
      } catch (e) {}
    }
    if (!s.mode) await loadElement(s, data);

    const idx = indexOf(s);
    if (idx < 0) { dispose(s); return; } // inzwischen entfernt oder ersetzt
    if (s.mode === 'fail') {
      if (isNew) dbDel(key(idx));
      setStatus('Nicht abspielbar: .' + ext(s.file), false);
    } else if (isNew) {
      setStatus(s.unsaved ? 'Sound läuft, wird aber nicht gespeichert' : 'Geladen: ' + s.name, false);
    }
    render(idx);
    if (sheetI === idx) fillTrim();
  }

  // Sounds des aktuellen Boards laden und sofort abspielbereit machen
  function loadBoard() {
    const token = ++loadToken;
    closeSheet();
    stopAll();
    pads.forEach((p, i) => { if (p.s) dispose(p.s); p.s = null; render(i); });
    boardBtn.textContent = curBoard().name + ' ▾';
    const b = cur * 16;
    tx('readonly', (st, out) => { st.getAll(IDBKeyRange.bound(b, b + 15)).onsuccess = (e) => { out.v = e.target.result; }; })
      .then((rows) => {
        if (token !== loadToken) return;
        (rows || []).forEach((row) => { if (!pads[row.i - b].s) loadSound(row.i - b, fromRow(row), row.data, false); });
      }).catch(() => {});
  }

  // ---------- Felder ----------
  function render(i) {
    const pad = pads[i], s = pad.s, el = pad.el;
    el.style.setProperty('--h', s && s.hue !== null ? s.hue : HUES[i]);
    el.classList.toggle('empty', !s);
    el.classList.toggle('loaded', !!s);
    el.classList.toggle('failed', !!s && s.mode === 'fail');
    el.classList.toggle('loading', !!s && !s.mode);
    pad.emoji.textContent = s ? s.emoji : '';
    pad.label.textContent = !s ? 'Leer' : (s.mode === 'fail' ? 'Format ' + ext(s.file) + ' nicht unterstützt' : s.name);
    el.setAttribute('aria-label', s ? s.name : 'Leeres Feld');
  }

  function clearPad(i) {
    const s = pads[i].s;
    if (current === i) stopAll();
    if (s) dispose(s);
    pads[i].s = null;
    dbDel(key(i));
    render(i);
  }

  function swapPads(a, b) {
    stopAll();
    const t = pads[a].s; pads[a].s = pads[b].s; pads[b].s = t;
    render(a); render(b);
    dbSwap(key(a), key(b));
  }

  function pickFile(i) { targetIndex = i; fileInput.value = ''; fileInput.click(); }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    const i = targetIndex;
    targetIndex = null;
    if (!file || i === null) return;
    readBuffer(file).then((data) => {
      const old = pads[i].s;
      const s = newSound(file.name, file.type);
      if (old) { // beim Ersetzen Farbe und Emoji behalten
        if (current === i) stopAll();
        s.emoji = old.emoji; s.hue = old.hue;
        dispose(old);
      }
      loadSound(i, s, data, true);
    }).catch(() => setStatus('Datei nicht lesbar (in iCloud? erst laden)', false));
  });

  // Ziehen zum Verschieben (nur im Belegen-Modus)
  let drag = null;
  let suppressClick = false;
  function padAt(x, y, except) {
    for (let k = 0; k < pads.length; k++) {
      if (k === except || pads[k].el.classList.contains('off')) continue;
      const r = pads[k].el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return k;
    }
    return null;
  }
  function setOver(k) {
    if (drag.over === k) return;
    if (drag.over !== null) pads[drag.over].el.classList.remove('drop');
    drag.over = k;
    if (k !== null) pads[k].el.classList.add('drop');
  }

  for (let i = 0; i < 16; i++) {
    const el = document.createElement('div');
    el.className = 'pad empty';
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.innerHTML = '<div class="fill"></div><div class="body"><div class="emoji"></div><div class="label">Leer</div></div>';
    grid.appendChild(el);
    pads.push({ el, label: el.querySelector('.label'), emoji: el.querySelector('.emoji'), fill: el.querySelector('.fill'), s: null });
    render(i);

    el.addEventListener('click', () => {
      if (suppressClick) return;
      if (!editing) play(i);
      else if (pads[i].s) openSheet(i);
      else pickFile(i);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
    });

    el.addEventListener('pointerdown', (e) => {
      if (!editing || !pads[i].s || e.button > 0 || drag) return;
      drag = { i, id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, over: null };
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || drag.i !== i || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 10) return;
      drag.moved = true;
      el.classList.add('dragging');
      el.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(1.06)';
      setOver(padAt(e.clientX, e.clientY, i));
    });
    const endDrag = (e, commit) => {
      if (!drag || drag.i !== i || drag.id !== e.pointerId) return;
      const d = { moved: drag.moved, over: drag.over };
      setOver(null);
      drag = null;
      el.classList.remove('dragging');
      el.style.transform = '';
      if (!d.moved) return;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 350);
      if (commit && d.over !== null) {
        swapPads(i, d.over);
        setStatus('Verschoben: ' + pads[d.over].s.name, false);
      }
    };
    el.addEventListener('pointerup', (e) => endDrag(e, true));
    el.addEventListener('pointercancel', (e) => endDrag(e, false));
  }

  // ---------- Abspielen ----------
  function tick() {
    if (current === null) return;
    const pad = pads[current], s = pad.s, p = playInfo;
    let pos = 0;
    if (s.mode === 'buf') pos = ctx.currentTime - p.t0;
    else if (s.audio) {
      pos = s.audio.currentTime - p.start;
      if (s.audio.currentTime >= p.end) { stopAll(); return; }
    }
    const frac = isFinite(p.len) && p.len > 0 ? pos / p.len : 0;
    pad.fill.style.transform = 'scaleY(' + Math.max(0, Math.min(1, frac)) + ')';
    raf = requestAnimationFrame(tick);
  }

  function finish() {
    if (current === null) return;
    const pad = pads[current];
    current = null; playInfo = null;
    cancelAnimationFrame(raf);
    pad.el.classList.remove('playing');
    pad.fill.style.transform = 'scaleY(0)';
    stopBtn.disabled = true;
    syncPreview();
    idleStatus();
  }

  function stopAll() {
    if (current === null) return;
    const s = pads[current].s;
    if (s) {
      if (s.mode === 'el' && s.audio) { s.audio.pause(); }
      if (s.mode === 'buf' && playInfo && playInfo.src) {
        playInfo.src.onended = null;
        try { playInfo.src.stop(); } catch (e) {}
      }
    }
    finish();
  }

  function play(i) {
    const s = pads[i].s;
    if (!s) { setStatus('Feld ist leer. Oben „Belegen“ tippen.', false); return; }
    if (s.mode === 'fail') { setStatus('Dieses Format geht nicht. Besser mp3 oder m4a.', false); return; }
    if (!s.mode) { setStatus('Wird noch geladen …', false); return; }
    if (current === i) { stopAll(); return; }
    stopAll();

    const dur = s.dur || Infinity;
    const end = s.end !== null ? Math.min(s.end, dur) : dur;
    const start = Math.max(0, Math.min(s.start || 0, end - 0.02));
    const info = { start, end, len: end - start, t0: 0, src: null };

    if (s.mode === 'el') {
      try { s.audio.currentTime = start; } catch (e) {}
      const p = s.audio.play();
      if (p && p.catch) p.catch(() => { if (current === i) finish(); setStatus('Abspielen fehlgeschlagen', false); });
    } else {
      const c = getCtx();
      if (c.state !== 'running') c.resume().catch(() => {});
      const src = c.createBufferSource();
      src.buffer = s.buffer;
      src.connect(c.destination);
      src.onended = () => { if (playInfo && playInfo.src === src) finish(); };
      info.src = src;
      info.t0 = c.currentTime;
      src.start(0, start, Math.max(0.02, info.len));
    }
    current = i;
    playInfo = info;
    pads[i].el.classList.add('playing');
    stopBtn.disabled = false;
    setStatus('Läuft: ' + s.name, true);
    syncPreview();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(tick);
    keepAwake();
  }

  stopBtn.addEventListener('click', stopAll);

  editBtn.addEventListener('click', () => {
    stopAll();
    editing = !editing;
    document.body.classList.toggle('editing', editing);
    editBtn.classList.toggle('active', editing);
    editBtn.textContent = editing ? 'Fertig' : 'Belegen';
    idleStatus();
  });

  // ---------- Bearbeiten-Fenster: Name, Emoji, Farbe, Zuschnitt ----------
  const sheet = $('sheet'), fEmoji = $('fEmoji'), fName = $('fName'), swatches = $('swatches');
  const trimBox = $('trimBox'), wave = $('wave'), rStart = $('rStart'), rEnd = $('rEnd');
  const tStart = $('tStart'), tEnd = $('tEnd'), tLen = $('tLen'), bPreview = $('bPreview');
  let sheetI = null;

  function fmt(t) { return t.toFixed(2).replace('.', ',') + ' s'; }
  function syncPreview() { bPreview.textContent = current !== null && current === sheetI ? 'Stopp' : 'Vorhören'; }

  [null].concat(SWATCHES).forEach((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw' + (h === null ? ' auto' : '');
    b.dataset.h = h === null ? '' : h;
    if (h === null) b.textContent = 'Auto'; else b.style.setProperty('--h', h);
    b.setAttribute('aria-label', h === null ? 'Standardfarbe' : 'Farbe ' + (SWATCHES.indexOf(h) + 1));
    swatches.appendChild(b);
  });
  function markSwatch(s) {
    swatches.querySelectorAll('.sw').forEach((b) => b.classList.toggle('on', b.dataset.h === (s.hue === null ? '' : String(s.hue))));
  }
  swatches.addEventListener('click', (e) => {
    const b = e.target.closest('.sw');
    if (!b || sheetI === null) return;
    const s = pads[sheetI].s;
    s.hue = b.dataset.h === '' ? null : parseInt(b.dataset.h, 10);
    markSwatch(s); render(sheetI); dbMeta(sheetI);
  });

  function peaksOf(s) {
    if (s.peaks || !s.buffer) return s.peaks;
    const N = 240, ch = s.buffer.getChannelData(0), step = Math.max(1, Math.floor(ch.length / N));
    const stride = Math.max(1, Math.floor(step / 200));
    const out = new Float32Array(N);
    let max = 0.0001;
    for (let k = 0; k < N; k++) {
      let m = 0;
      const from = k * step, to = Math.min(ch.length, from + step);
      for (let j = from; j < to; j += stride) { const v = Math.abs(ch[j]); if (v > m) m = v; }
      out[k] = m; if (m > max) max = m;
    }
    for (let k = 0; k < N; k++) out[k] /= max;
    return (s.peaks = out);
  }
  function drawWave() {
    if (sheetI === null) return;
    const s = pads[sheetI].s;
    const dpr = window.devicePixelRatio || 1;
    const w = wave.clientWidth, h = wave.clientHeight;
    if (!w || !h) return;
    wave.width = Math.round(w * dpr); wave.height = Math.round(h * dpr);
    const g = wave.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.body);
    const on = css.getPropertyValue('--accent-text').trim(), off = css.getPropertyValue('--muted').trim();
    const a = (s.start || 0) / s.dur, b = (s.end !== null ? s.end : s.dur) / s.dur;
    const pk = peaksOf(s);
    if (!pk) { // ohne Wellenform: nur den gewählten Bereich zeigen
      g.globalAlpha = 0.3; g.fillStyle = off; g.fillRect(0, h / 2 - 2, w, 4);
      g.globalAlpha = 1; g.fillStyle = on; g.fillRect(a * w, h / 2 - 3, (b - a) * w, 6);
      return;
    }
    const bw = w / pk.length;
    for (let k = 0; k < pk.length; k++) {
      const x = k * bw, f = (k + 0.5) / pk.length, bh = Math.max(2, pk[k] * (h - 8));
      const inside = f >= a && f <= b;
      g.globalAlpha = inside ? 1 : 0.35;
      g.fillStyle = inside ? on : off;
      g.fillRect(x, (h - bh) / 2, Math.max(1, bw - 1), bh);
    }
    g.globalAlpha = 1;
  }
  function showTrim() {
    const s = pads[sheetI].s;
    const end = s.end !== null ? s.end : s.dur;
    tStart.textContent = fmt(s.start || 0);
    tEnd.textContent = fmt(end);
    tLen.textContent = 'Länge ' + fmt(end - (s.start || 0));
    drawWave();
  }
  function fillTrim() {
    const s = pads[sheetI].s;
    const has = s.dur > 0.1;
    trimBox.hidden = !has;
    if (!has) return;
    rStart.max = rEnd.max = s.dur;
    rStart.value = s.start || 0;
    rEnd.value = s.end !== null ? s.end : s.dur;
    showTrim();
  }
  function onTrim(which) {
    if (sheetI === null) return;
    const s = pads[sheetI].s;
    if (current === sheetI) stopAll();
    let a = parseFloat(rStart.value), b = parseFloat(rEnd.value);
    const gap = Math.min(0.05, s.dur / 2);
    if (which === 'start' && a > b - gap) { a = Math.max(0, b - gap); rStart.value = a; }
    if (which === 'end' && b < a + gap) { b = Math.min(s.dur, a + gap); rEnd.value = b; }
    s.start = a;
    s.end = b >= s.dur - 0.005 ? null : b;
    showTrim();
  }
  rStart.addEventListener('input', () => onTrim('start'));
  rEnd.addEventListener('input', () => onTrim('end'));
  rStart.addEventListener('change', () => dbMeta(sheetI));
  rEnd.addEventListener('change', () => dbMeta(sheetI));

  function openSheet(i) {
    stopAll();
    sheetI = i;
    const s = pads[i].s;
    fEmoji.value = s.emoji;
    fName.value = s.name;
    markSwatch(s);
    sheet.hidden = false;
    fillTrim();
    syncPreview();
  }
  function closeSheet() {
    if (sheetI === null) return;
    stopAll();
    if (pads[sheetI].s) dbMeta(sheetI);
    sheet.hidden = true;
    sheetI = null;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    idleStatus();
  }
  fName.addEventListener('input', () => {
    const s = pads[sheetI].s;
    s.name = fName.value.trim() || baseName(s.file);
    render(sheetI);
  });
  fEmoji.addEventListener('input', () => {
    const s = pads[sheetI].s;
    s.emoji = fEmoji.value.trim();
    render(sheetI);
  });
  fName.addEventListener('change', () => dbMeta(sheetI));
  fEmoji.addEventListener('change', () => dbMeta(sheetI));
  bPreview.addEventListener('click', () => { if (current === sheetI) stopAll(); else play(sheetI); });
  $('bReplace').addEventListener('click', () => { const i = sheetI; closeSheet(); pickFile(i); });
  $('bRemove').addEventListener('click', () => { const i = sheetI; closeSheet(); clearPad(i); setStatus('Feld geleert', false); });
  $('bDone').addEventListener('click', closeSheet);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

  // ---------- Boards ----------
  const boardSheet = $('boardSheet'), boardList = $('boardList'), bName = $('bName'), bDelBoard = $('bDelBoard');
  const importInput = $('importInput');

  function renderBoards() {
    boardList.textContent = '';
    boards.forEach((b) => {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'chip' + (b.id === cur ? ' on' : '');
      c.textContent = b.name;
      c.addEventListener('click', () => { if (b.id !== cur) switchBoard(b.id); closeBoards(); });
      boardList.appendChild(c);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'chip';
    add.textContent = '+ Neues Board';
    add.addEventListener('click', addBoard);
    boardList.appendChild(add);
    bName.value = curBoard().name;
    bDelBoard.disabled = boards.length < 2;
  }
  function switchBoard(id) {
    cur = id;
    saveBoards();
    loadBoard();
    idleStatus();
  }
  function addBoard() {
    const b = { id: nextId++, name: 'Board ' + (boards.length + 1) };
    boards.push(b);
    switchBoard(b.id);
    renderBoards();
  }
  function openBoards() { stopAll(); renderBoards(); boardSheet.hidden = false; }
  function closeBoards() {
    if (boardSheet.hidden) return;
    boardSheet.hidden = true;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }
  boardBtn.addEventListener('click', openBoards);
  $('bBoardDone').addEventListener('click', closeBoards);
  boardSheet.addEventListener('click', (e) => { if (e.target === boardSheet) closeBoards(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeBoards(); });
  bName.addEventListener('input', () => {
    curBoard().name = bName.value.trim() || 'Board';
    boardBtn.textContent = curBoard().name + ' ▾';
    const on = boardList.querySelector('.chip.on');
    if (on) on.textContent = curBoard().name;
  });
  bName.addEventListener('change', saveBoards);
  bDelBoard.addEventListener('click', () => {
    if (boards.length < 2) return;
    const b = curBoard();
    if (!confirm('Board „' + b.name + '“ mit allen Sounds löschen?')) return;
    const from = b.id * 16;
    tx('readwrite', (st) => { st.delete(IDBKeyRange.bound(from, from + 15)); }).catch(() => {});
    boards = boards.filter((x) => x.id !== b.id);
    switchBoard(boards[0].id);
    renderBoards();
    setStatus('Board gelöscht', false);
  });

  // ---------- Sicherung: alle Boards und Sounds als eine Datei ----------
  // Aufbau: "SNDBRD1\n", 4 Byte Länge, Beschreibung als JSON, danach die Audiodaten am Stück
  const MAGIC = 'SNDBRD1\n';

  async function exportAll() {
    try {
      setStatus('Sicherung wird erstellt …', false);
      const all = await tx('readonly', (st, out) => { st.getAll().onsuccess = (e) => { out.v = e.target.result; }; });
      const rows = (all || []).filter((r) => r.i >= 0 && r.data);
      const head = { app: 'soundboard', v: 1, boards, cur, sounds: rows.map((r) => {
        const s = fromRow(r);
        return Object.assign({ i: r.i, size: r.data.byteLength }, meta(s));
      }) };
      const enc = new TextEncoder();
      const hb = enc.encode(JSON.stringify(head));
      const pre = new Uint8Array(12);
      pre.set(enc.encode(MAGIC));
      new DataView(pre.buffer).setUint32(8, hb.length, true);
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const name = 'soundboard-sicherung-' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + '.sbk';
      const file = new File([pre, hb].concat(rows.map((r) => r.data)), name, { type: 'application/octet-stream' });
      const done = rows.length + ' Sounds gesichert';

      // Auf dem iPhone über „Teilen“ (z. B. „In Dateien sichern“), sonst als Download
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file] }); setStatus(done, false); return; }
        catch (e) { if (e && e.name === 'AbortError') { idleStatus(); return; } }
      }
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url; link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      setStatus(done, false);
    } catch (e) { setStatus('Sicherung fehlgeschlagen', false); }
  }

  async function importFile(file) {
    try {
      setStatus('Sicherung wird eingelesen …', false);
      const pre = new Uint8Array(await readBuffer(file.slice(0, 12)));
      if (pre.length < 12 || new TextDecoder().decode(pre.subarray(0, 8)) !== MAGIC) throw new Error('magic');
      const len = new DataView(pre.buffer).getUint32(8, true);
      if (len > 5000000 || 12 + len > file.size) throw new Error('head');
      const head = JSON.parse(new TextDecoder().decode(await readBuffer(file.slice(12, 12 + len))));
      if (!head || head.app !== 'soundboard' || !Array.isArray(head.boards) || !Array.isArray(head.sounds)) throw new Error('form');
      let total = 12 + len;
      head.sounds.forEach((s) => {
        if (!s || !Number.isInteger(s.i) || s.i < 0 || !Number.isInteger(s.size) || s.size <= 0) throw new Error('sound');
        total += s.size;
      });
      if (total > file.size) throw new Error('size');

      // Ist noch nichts belegt, ersetzt die Sicherung das leere Start-Board; sonst kommen die Boards dazu
      const used = await tx('readonly', (st, out) => { st.count(IDBKeyRange.lowerBound(0)).onsuccess = (e) => { out.v = e.target.result; }; });
      const fresh = boards.length === 1 && !used;
      const map = new Map(), added = [];
      head.boards.slice(0, 50).forEach((b) => {
        if (!b || !Number.isInteger(b.id) || map.has(b.id)) return;
        const id = fresh && !added.length ? boards[0].id : nextId++;
        map.set(b.id, id);
        added.push({ id, name: String(b.name || 'Board').slice(0, 40) });
      });
      if (!added.length) throw new Error('boards');

      let off = 12 + len, n = 0;
      for (const s of head.sounds) {
        const part = file.slice(off, off + s.size);
        off += s.size;
        const id = map.get(Math.floor(s.i / 16));
        if (id === undefined) continue;
        const data = await readBuffer(part);
        const row = {
          i: id * 16 + (s.i % 16), data,
          file: String(s.file || 'Sound').slice(0, 200), type: String(s.type || '').slice(0, 100),
          name: String(s.name || '').slice(0, 40), emoji: String(s.emoji || '').slice(0, 8),
          hue: Number.isFinite(s.hue) ? s.hue : null,
          start: Number.isFinite(s.start) && s.start > 0 ? s.start : 0,
          end: Number.isFinite(s.end) ? s.end : null
        };
        await tx('readwrite', (st) => { st.put(row); });
        n++;
      }
      boards = fresh ? added : boards.concat(added);
      switchBoard(added[0].id);
      renderBoards();
      setStatus(n + ' Sounds in ' + added.length + (added.length === 1 ? ' Board' : ' Boards') + ' eingelesen', false);
    } catch (e) {
      const full = e && e.name === 'QuotaExceededError';
      setStatus(full ? 'Zu wenig Speicherplatz für die Sicherung' : 'Das ist keine gültige Sicherung', false);
    }
  }
  $('bExport').addEventListener('click', exportAll);
  $('bImport').addEventListener('click', () => { importInput.value = ''; importInput.click(); });
  importInput.addEventListener('change', () => {
    const file = importInput.files && importInput.files[0];
    if (file) importFile(file);
  });

  // ---------- Bildschirm wach halten ----------
  let wake = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => { wake = null; });
      }
    } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // ---------- Layout: 2×4 / 4×4 ----------
  const wrap = $('wrap');
  const segCount = $('segCount');
  let count = prefGet('count') === '16' ? 16 : 8;
  const GAP = 10;

  function fit() {
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (!w || !h) return;
    // Die Anordnung wählen, bei der die Felder am grössten werden
    // Felder dürfen leicht rechteckig sein, damit der Bildschirm gut ausgefüllt wird
    let cols = 4, pw = 0, ph = 0;
    (count === 16 ? [4, 8] : [2, 4]).forEach((c) => {
      const r = count / c;
      let cw = Math.min((w - GAP * (c - 1)) / c, 220);
      let ch = Math.min((h - GAP * (r - 1)) / r, 220);
      cw = Math.floor(Math.min(cw, ch * 1.35));
      ch = Math.floor(Math.min(ch, cw * 1.35));
      if (cw * ch > pw * ph) { pw = cw; ph = ch; cols = c; }
    });
    grid.style.gridTemplateColumns = 'repeat(' + cols + ', ' + Math.max(40, pw) + 'px)';
    grid.style.gridAutoRows = Math.max(40, ph) + 'px';
    grid.style.setProperty('--size', Math.max(40, Math.min(pw, ph)) + 'px');
    if (sheetI !== null && !trimBox.hidden) drawWave();
  }

  function applyCount() {
    pads.forEach((pad, i) => pad.el.classList.toggle('off', i >= count));
    fit();
  }
  function markSeg() {
    segCount.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(count)));
  }
  segCount.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    count = parseInt(b.dataset.v, 10);
    prefSet('count', String(count));
    if (current !== null && current >= count) stopAll();
    markSeg();
    applyCount();
  });

  markSeg();
  applyCount();
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', () => setTimeout(fit, 150));
  if ('ResizeObserver' in window) new ResizeObserver(fit).observe(wrap);

  // ---------- Tag-/Nachtmodus ----------
  const themeBtn = $('themeBtn');
  const themeColor = $('themeColor');
  function applyTheme(day) {
    document.body.classList.toggle('day', day);
    themeBtn.textContent = day ? '☀' : '☾';
    themeBtn.setAttribute('aria-label', day ? 'Auf Nachtmodus wechseln' : 'Auf Tagmodus wechseln');
    themeColor.setAttribute('content', day ? '#fbf8ff' : '#140f24');
  }
  applyTheme(prefGet('theme') === 'day');
  themeBtn.addEventListener('click', () => {
    const day = !document.body.classList.contains('day');
    applyTheme(day);
    prefSet('theme', day ? 'day' : 'night');
  });

  // ---------- Gespeicherte Sounds laden, Offline-Betrieb einschalten ----------
  tx('readonly', (st, out) => { st.get(-1).onsuccess = (e) => { out.v = e.target.result; }; })
    .then((row) => {
      if (row && Array.isArray(row.boards) && row.boards.length) {
        boards = row.boards;
        nextId = row.nextId || Math.max.apply(null, boards.map((b) => b.id)) + 1;
        cur = boards.some((b) => b.id === row.cur) ? row.cur : boards[0].id;
      }
    })
    .catch(() => {})
    .then(loadBoard);
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
  }
})();
