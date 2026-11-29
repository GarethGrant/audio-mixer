(() => {
  'use strict';

  const ACCENTS = ['#4f9dff', '#ff7a59', '#3ecf8e', '#c77dff', '#ffc145', '#ff5fa2', '#36d1dc', '#a3e635'];
  const DEFAULTS = { fadeIn: 5, fadeOut: 8, fadeToPct: 30, fadeToSecs: 10, totalMin: 3, level: 100, loop: false };
  const STORE_KEY = 'audioMixer.v1';
  const START_DECKS = 6;
  const MAX_RESTORED_DECKS = 24;

  // Saved settings come from localStorage, which every site on this origin
  // (every GitHub Pages site under the same github.io address) can write to. Only accept known keys
  // with sane values; anything else falls back to the default.
  const LIMITS = {
    fadeIn: [0, 600], fadeOut: [0, 600], fadeToPct: [0, 100],
    fadeToSecs: [0, 600], totalMin: [0.1, 180], level: [0, 100],
  };
  function cleanSettings(raw) {
    const out = Object.assign({}, DEFAULTS);
    if (!raw || typeof raw !== 'object') return out;
    for (const key of Object.keys(LIMITS)) {
      const v = raw[key];
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.min(LIMITS[key][1], Math.max(LIMITS[key][0], v));
    }
    out.fadeToPct = Math.round(out.fadeToPct);
    out.level = Math.round(out.level);
    out.loop = raw.loop === true;
    return out;
  }

  const $ = (sel, el = document) => el.querySelector(sel);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pctToGain = p => Math.pow(p / 100, 2);   // perceptual taper for level sliders

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }
  function fmtShort(sec) { return sec >= 60 ? fmt(sec) : Math.ceil(sec) + 's'; }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
  }

  // ---------- Audio context (created on first tap, as browsers require) ----------
  let ctx = null, master = null, masterPct = 100;
  function ensureCtx() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.gain.value = pctToGain(masterPct);
      master.connect(ctx.destination);
      // iOS: play even when the ring/silent switch is on
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
    }
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    return ctx;
  }

  // ---------- Deck ----------
  const decks = [];

  class Deck {
    constructor(settings) {
      this.s = cleanSettings(settings);
      this.audio = new Audio();
      this.audio.preload = 'auto';
      this.audio.loop = !!this.s.loop;
      this.audio.setAttribute('playsinline', '');
      this.url = null;
      this.loaded = false;
      this.plan = [];      // scheduled fade segments on the audio clock
      this.base = 0;       // fader value before the first segment
      this.planEnd = 0;
      this.stopAt = null;  // audio-clock time at which to stop (after a fade out)
      this.auto = false;
      this.dragging = false;
      this.build();
    }

    // Audio graph: <audio> -> fader (fades) -> trim (level slider) -> analyser -> master
    ensureGraph() {
      ensureCtx();
      if (this.src) return;
      this.src = ctx.createMediaElementSource(this.audio);
      this.fader = ctx.createGain();
      this.fader.gain.value = 0;
      this.trim = ctx.createGain();
      this.trim.gain.value = pctToGain(this.s.level);
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.buf = new Float32Array(this.analyser.fftSize);
      this.src.connect(this.fader).connect(this.trim).connect(this.analyser).connect(master);
    }

    get playing() { return this.loaded && !this.audio.paused; }

    gainAt(t) {
      let v = this.base;
      for (const p of this.plan) {
        if (t < p.t0) return v;
        if (t < p.t0 + p.dur) {
          const a = Math.sqrt(p.from), b = Math.sqrt(p.to);
          const x = a + (b - a) * (t - p.t0) / p.dur;
          return x * x;
        }
        v = p.to;
      }
      return v;
    }
    currentGain() { return ctx && this.fader ? this.gainAt(ctx.currentTime) : 0; }

    // Schedule a chain of fades on the audio thread so they stay smooth
    // even if the screen locks or the tab goes to the background.
    // segs: [{ to: 0..1, dur: seconds, delay: seconds-before-start, label }]
    setPlan(segs) {
      this.ensureGraph();
      const g = this.fader.gain, now = ctx.currentTime, cur = this.gainAt(now);
      g.cancelScheduledValues(0);
      g.setValueAtTime(cur, now);
      this.base = cur; this.plan = []; this.stopAt = null;
      let t = now, v = cur;
      for (const s of segs) {
        t += s.delay || 0;
        const dur = Math.max(0.02, s.dur);
        g.setValueAtTime(v, t);
        // Equal-loudness-ish curve: interpolate in sqrt space, approximate with short linear ramps
        const n = clamp(Math.ceil(dur * 10), 2, 600);
        const a = Math.sqrt(v), b = Math.sqrt(s.to);
        for (let i = 1; i <= n; i++) {
          const x = a + (b - a) * (i / n);
          g.linearRampToValueAtTime(x * x, t + dur * (i / n));
        }
        this.plan.push({ t0: t, dur, from: v, to: s.to, label: s.label });
        t += dur; v = s.to;
      }
      this.planEnd = t;
    }
    setGain(v) { this.ensureGraph(); this.base = v; this.plan = []; this.stopAt = null;
      const g = this.fader.gain; g.cancelScheduledValues(0); g.setValueAtTime(v, ctx.currentTime); }
    holdGain() { this.setGain(this.currentGain()); }

    async startAudio() {
      this.ensureGraph();
      if (!this.audio.paused) return true;
      try { await this.audio.play(); return true; }
      catch (e) { toast('Could not play this file: ' + (e.message || e.name)); this.setGain(0); return false; }
    }

    // ---- Actions ----
    load(file) {
      if (!file) return;
      if (!/^audio\//.test(file.type) && !/\.(mp3|m4a|aac|wav|ogg|oga|flac|opus|webm)$/i.test(file.name)) {
        toast('That does not look like an audio file'); return;
      }
      this.stop();
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(file);
      this.audio.src = this.url;
      this.audio.load();
      this.loaded = true;
      this.name = file.name.replace(/\.[^.]+$/, '');
      this.el.title.textContent = this.name;
      this.el.title.title = file.name;
      this.el.title.classList.remove('empty');
      this.setEnabled(true);
      this.ensureGraph();   // the Open tap counts as the user gesture that unlocks audio
    }

    togglePlay() {
      if (!this.loaded) return;
      this.auto = false;
      if (this.playing) {
        this.holdGain();
        this.audio.pause();
      } else {
        this.ensureGraph();
        if (this.currentGain() < 0.02) this.setGain(1); else this.holdGain();
        this.startAudio();
      }
    }

    stop() {
      this.auto = false;
      if (this.fader) this.setGain(0);
      this.audio.pause();
      if (this.loaded) { try { this.audio.currentTime = 0; } catch (e) {} }
    }

    fadeIn() {
      if (!this.loaded) return;
      this.auto = false;
      this.ensureGraph();
      if (!this.playing) this.setGain(this.audio.currentTime > 0 ? this.currentGain() : 0);
      this.setPlan([{ to: 1, dur: this.s.fadeIn, label: 'Fading in' }]);
      this.startAudio();
    }

    fadeOut() {
      if (!this.playing) return;
      this.auto = false;
      this.setPlan([{ to: 0, dur: this.s.fadeOut, label: 'Fading out' }]);
      this.stopAt = this.planEnd;
    }

    fadeTo() {
      if (!this.loaded) return;
      this.auto = false;
      this.ensureGraph();
      if (!this.playing) this.setGain(this.audio.currentTime > 0 ? this.currentGain() : 0);
      const to = pctToGain(this.s.fadeToPct);
      this.setPlan([{ to, dur: this.s.fadeToSecs, label: 'Fading to ' + this.s.fadeToPct + '%' }]);
      if (to <= 0) this.stopAt = this.planEnd;
      this.startAudio();
    }

    toggleAuto() {
      if (!this.loaded) return;
      if (this.auto) {           // cancel: keep playing at the current level
        this.auto = false;
        this.holdGain();
        return;
      }
      this.ensureGraph();
      if (!this.playing) this.setGain(this.audio.currentTime > 0 ? this.currentGain() : 0);
      const total = Math.max(1, this.s.totalMin * 60);
      let fi = this.s.fadeIn, fo = this.s.fadeOut;
      if (fi + fo > total) { const k = total / (fi + fo); fi *= k; fo *= k; }
      const hold = total - fi - fo;
      this.setPlan([
        { to: 1, dur: fi, label: 'Auto · fading in' },
        { to: 0, dur: fo, delay: hold, label: 'Auto · fading out' },
      ]);
      this.stopAt = this.planEnd;
      this.auto = true;
      this.startAudio();
    }

    remove() {
      this.stop();
      if (this.src) { try { this.src.disconnect(); this.analyser.disconnect(); } catch (e) {} }
      if (this.url) URL.revokeObjectURL(this.url);
      this.root.remove();
      decks.splice(decks.indexOf(this), 1);
      renumber(); save();
    }

    // ---- UI ----
    build() {
      const root = $('#deckTpl').content.firstElementChild.cloneNode(true);
      this.root = root;
      const q = c => $(c, root);
      this.el = {
        num: q('.num'), title: q('.title'), status: q('.status'),
        load: q('.load'), remove: q('.remove'), file: q('.file'),
        seek: q('.seek'), elapsed: q('.elapsed'), remaining: q('.remaining'),
        play: q('.play'), iPlay: q('.i-play'), iPause: q('.i-pause'), playLabel: q('.play-label'),
        stop: q('.stop'), fadein: q('.fadein'), fadeout: q('.fadeout'),
        level: q('.level'), levelVal: q('.level-val'), vu: q('.vu-fill'), fadefill: q('.fadefill'),
        fi: q('.fi'), fo: q('.fo'), fadeto: q('.fadeto'), ftpct: q('.ftpct'), ftpctVal: q('.ftpct-val'),
        fts: q('.fts'), auto: q('.auto'), total: q('.total'), loop: q('.loop'),
      };
      const e = this.el, s = this.s;

      e.level.value = s.level; e.levelVal.textContent = s.level + '%';
      e.fi.value = s.fadeIn; e.fo.value = s.fadeOut;
      e.ftpct.value = s.fadeToPct; e.ftpctVal.textContent = s.fadeToPct + '%';
      e.fts.value = s.fadeToSecs; e.total.value = s.totalMin; e.loop.checked = s.loop;

      e.load.onclick = () => { ensureCtx(); e.file.click(); };
      e.file.onchange = () => { this.load(e.file.files[0]); e.file.value = ''; };
      e.remove.onclick = () => {
        if (this.loaded && !confirm('Remove this deck?')) return;
        this.remove();
      };

      e.play.onclick = () => this.togglePlay();
      e.stop.onclick = () => this.stop();
      e.fadein.onclick = () => this.fadeIn();
      e.fadeout.onclick = () => this.fadeOut();
      e.fadeto.onclick = () => this.fadeTo();
      e.auto.onclick = () => this.toggleAuto();

      e.seek.addEventListener('input', () => {
        this.dragging = true;
        const d = this.audio.duration;
        if (isFinite(d)) e.elapsed.textContent = fmt(d * e.seek.value / 1000);
      });
      e.seek.addEventListener('change', () => {
        const d = this.audio.duration;
        if (isFinite(d)) this.audio.currentTime = d * e.seek.value / 1000;
        this.dragging = false;
      });

      e.level.addEventListener('input', () => {
        s.level = +e.level.value; e.levelVal.textContent = s.level + '%';
        if (this.trim) this.trim.gain.setTargetAtTime(pctToGain(s.level), ctx.currentTime, 0.03);
      });
      e.level.addEventListener('change', save);
      e.ftpct.addEventListener('input', () => { s.fadeToPct = +e.ftpct.value; e.ftpctVal.textContent = s.fadeToPct + '%'; });
      e.ftpct.addEventListener('change', save);

      const num = (input, key, lo, hi) => input.addEventListener('change', () => {
        let v = parseFloat(input.value);
        if (!isFinite(v)) v = DEFAULTS[key];
        v = clamp(v, lo, hi); input.value = v; s[key] = v; save();
      });
      num(e.fi, 'fadeIn', 0, 600); num(e.fo, 'fadeOut', 0, 600);
      num(e.fts, 'fadeToSecs', 0, 600); num(e.total, 'totalMin', 0.1, 180);

      e.loop.onchange = () => { s.loop = e.loop.checked; this.audio.loop = s.loop; save(); };

      this.audio.addEventListener('ended', () => { if (!this.audio.loop) this.stop(); });
      this.audio.addEventListener('error', () => {
        if (this.loaded) toast('This browser cannot play "' + (this.name || 'that file') + '"');
      });

      // Drag & drop a file onto the deck (desktop)
      root.addEventListener('dragover', ev => { ev.preventDefault(); root.classList.add('dragover'); });
      root.addEventListener('dragleave', () => root.classList.remove('dragover'));
      root.addEventListener('drop', ev => {
        ev.preventDefault(); root.classList.remove('dragover');
        const f = ev.dataTransfer.files && ev.dataTransfer.files[0];
        if (f) { ensureCtx(); this.load(f); }
      });
    }

    setEnabled(on) {
      const e = this.el;
      [e.play, e.stop, e.fadein, e.fadeout, e.fadeto, e.auto, e.seek].forEach(b => b.disabled = !on);
    }

    setAccent(color) { this.root.style.setProperty('--accent', color); }

    tick() {
      const e = this.el, a = this.audio;
      const playing = this.playing;
      const now = ctx ? ctx.currentTime : 0;

      // Stop after a fade out finishes
      if (this.stopAt != null && ctx && now >= this.stopAt) { this.stop(); }

      this.root.classList.toggle('playing', playing);
      e.play.classList.toggle('on', playing);
      e.iPlay.style.display = playing ? 'none' : '';
      e.iPause.style.display = playing ? '' : 'none';
      e.playLabel.textContent = playing ? 'Pause' : 'Play';
      e.auto.classList.toggle('on', this.auto);
      e.auto.textContent = this.auto ? 'Cancel auto' : 'Auto run';

      const d = a.duration, t = a.currentTime;
      if (!this.dragging) {
        e.seek.value = isFinite(d) && d > 0 ? Math.round(t / d * 1000) : 0;
        e.elapsed.textContent = fmt(t);
      }
      e.remaining.textContent = isFinite(d) ? '-' + fmt(d - t) : '-0:00';

      const g = this.currentGain();
      e.fadefill.style.width = (playing ? Math.sqrt(g) * 100 : 0) + '%';

      // Output meter
      let level = 0;
      if (playing && this.analyser) {
        this.analyser.getFloatTimeDomainData(this.buf);
        let sum = 0; for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
        const rms = Math.sqrt(sum / this.buf.length);
        level = clamp((20 * Math.log10(rms + 1e-9) + 48) / 48, 0, 1);  // -48 dB .. 0 dB
      }
      e.vu.style.width = (level * 100) + '%';

      // Status line
      let status, live = false;
      if (!this.loaded) status = 'Tap Open or drop a file here';
      else if (!playing) status = t > 0.05 ? 'Paused' : 'Ready';
      else {
        live = true;
        const pct = Math.round(Math.sqrt(g) * 100) + '%';
        const seg = this.plan.find(p => now < p.t0 + p.dur);
        if (seg && now >= seg.t0) {
          status = seg.label + ' · ' + fmtShort(seg.t0 + seg.dur - now) + ' · ' + pct;
        } else if (seg && this.auto) {
          status = 'Auto · fade out in ' + fmt(seg.t0 - now) + ' · ends in ' + fmt(this.planEnd - now);
        } else {
          status = 'Playing · ' + pct;
        }
      }
      if (e.status.textContent !== status) e.status.textContent = status;
      e.status.classList.toggle('live', live);
    }
  }

  // ---------- App ----------
  const grid = $('#decks'), addBtn = $('#addDeck');

  function addDeck(settings) {
    const d = new Deck(settings);
    decks.push(d);
    grid.insertBefore(d.root, addBtn);
    renumber();
    return d;
  }
  function renumber() {
    decks.forEach((d, i) => { d.el.num.textContent = i + 1; d.setAccent(ACCENTS[i % ACCENTS.length]); });
  }

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ master: masterPct, decks: decks.map(d => d.s) }));
    } catch (e) {}
  }
  function restore() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || null; } catch (e) { return null; }
  }

  const saved = restore();
  if (saved && Number.isFinite(saved.master)) masterPct = clamp(Math.round(saved.master), 0, 100);
  const list = saved && Array.isArray(saved.decks) ? saved.decks.slice(0, MAX_RESTORED_DECKS) : [];
  for (let i = 0; i < Math.max(START_DECKS, list.length); i++) addDeck(list[i]);

  const masterEl = $('#master'), masterVal = $('#masterVal');
  masterEl.value = masterPct; masterVal.textContent = masterPct + '%';
  masterEl.addEventListener('input', () => {
    masterPct = +masterEl.value; masterVal.textContent = masterPct + '%';
    if (master) master.gain.setTargetAtTime(pctToGain(masterPct), ctx.currentTime, 0.03);
  });
  masterEl.addEventListener('change', save);

  addBtn.onclick = () => { const d = addDeck(); save(); d.root.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); };
  $('#fadeAll').onclick = () => decks.forEach(d => d.fadeOut());
  $('#stopAll').onclick = () => decks.forEach(d => d.stop());

  // UI refresh loop (visual only — fades themselves run on the audio clock)
  function frame() { decks.forEach(d => d.tick()); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);
  // Backup loop so "stop after fade out" still happens when the screen is off
  setInterval(() => {
    if (!ctx) return;
    decks.forEach(d => { if (d.stopAt != null && ctx.currentTime >= d.stopAt) d.stop(); });
    updateWakeLock();
  }, 500);

  // Keep the screen awake while anything is playing (supported browsers)
  let wakeLock = null, wantLock = false;
  async function updateWakeLock() {
    const any = decks.some(d => d.playing);
    if (!('wakeLock' in navigator) || any === wantLock && (!any || wakeLock)) return;
    wantLock = any;
    try {
      if (any && !wakeLock && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!any && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { wantLock = false; updateWakeLock(); if (ctx) ctx.resume().catch(() => {}); }
  });

  // Offline / install support when served over http(s)
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // ---------- Install prompt ----------
  const installBar = $('#installBar'), installBtn = $('#installBtn'), iosSheet = $('#iosSheet');
  const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isMobile = isIOS || /Android/i.test(ua);
  const dismissed = (() => { try { return localStorage.getItem('audioMixer.installDismissed') === '1'; } catch (e) { return false; } })();
  let deferredPrompt = null;

  // Android / Chrome / Edge: the browser tells us when the app can be installed
  window.addEventListener('beforeinstallprompt', ev => {
    ev.preventDefault();
    deferredPrompt = ev;
    if (!isStandalone && !dismissed) installBar.classList.add('show');
  });
  window.addEventListener('appinstalled', () => { installBar.classList.remove('show'); toast('Installed — open it from your home screen'); });

  // iPhone / iPad: no install event, so show instructions instead
  if (isIOS && !isStandalone && !dismissed) installBar.classList.add('show');
  // Other mobile browsers (e.g. WhatsApp's built-in browser) may never fire the event — still offer help
  else if (isMobile && !isStandalone && !dismissed) setTimeout(() => { if (!deferredPrompt) installBar.classList.add('show'); }, 2500);

  installBtn.onclick = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice.catch(() => null);
      deferredPrompt = null;
      if (choice && choice.outcome === 'accepted') installBar.classList.remove('show');
    } else if (isIOS) {
      iosSheet.classList.add('show');
    } else {
      toast('Open this page in Chrome, then tap ⋮ → "Install app" or "Add to Home screen"');
    }
  };
  $('#installClose').onclick = () => {
    installBar.classList.remove('show');
    try { localStorage.setItem('audioMixer.installDismissed', '1'); } catch (e) {}
  };
  $('#iosClose').onclick = () => iosSheet.classList.remove('show');
  iosSheet.addEventListener('click', ev => { if (ev.target === iosSheet) iosSheet.classList.remove('show'); });
})();
