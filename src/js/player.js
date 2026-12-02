// Oynatma motoru: video/ses öğe havuzu, saat, ses ölçerleri
import { store } from './store.js';
import { layersAt, drawFrame, audioGain, collectInstances, seqView, MC } from './compositor.js';
import { clamp, EPS } from './utils.js';
import { buildChain, ensureWorklet, afxActive } from './audiofx.js';
import { previewUrl } from './proxy.js';
import { spreadUrl } from './platform.js';
import { isRemapped, speedAt, srcTimeAt, srcSpan, bakeClipAudio, decodeSegment, WindowSource } from './timemap.js';
import { AudioCache, AUDIO_CHUNK } from './audiocache.js';

const LOOKAHEAD = 1.5;

export class Player {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.pool = new Map(); // clipId -> { el, kind, mediaId, gain }
    this.spares = []; // boşa çıkmış ama sıcak öğeler
    this.images = new Map(); // mediaId -> HTMLImageElement
    this.playing = false;
    this.rate = 1;
    this.loop = false;
    this.audioCtx = null;
    this.master = null;
    this.analysers = [];
    this._raf = null;
    this._renderQueued = false;
    this.onFrame = null;
    this.quality = 1; // önizleme çözünürlük çarpanı
    this.audioCache = new AudioCache();
    this.audioCache.onFailure = (url) => {
      for (const [key, e] of this.pool) if (e.decoded && e.url === url) this.release(key);
      this.requestRender();
    };
    store.on('change', (d) => {
      // canlı düzenlemeler (ör. ses seviyesi sürükleme) zamanlamayı değiştirmez: her karede sıfırlama cızırtı yapar
      if (d?.live) { this.requestRender(); return; }
      this._prefetchAt = null;
      this.resetDecoded();
      if (this.playing) this.resetClock(store.playhead);
      this.requestRender();
    });
    store.on('playhead', () => {
      if (this.playing && !this._advancing) { this.resetDecoded(); this.resetClock(store.playhead); }
      if (!this.playing) this.requestRender();
    });
    store.on('media-cache', () => this.requestRender());
    store.on('proxy', () => { for (const k of [...this.pool.keys()]) this.release(k); this.dropSpares(); this.requestRender(); });
  }

  ensureAudio() {
    if (this.audioCtx) { if (this.audioCtx.state === 'suspended') this.audioCtx.resume(); return; }
    const ac = new AudioContext({ latencyHint: 'playback' });
    this.audioCtx = ac;
    this.master = ac.createGain();
    const splitter = ac.createChannelSplitter(2);
    this.analysers = [ac.createAnalyser(), ac.createAnalyser()];
    this.analysers.forEach((a) => { a.fftSize = 1024; a.smoothingTimeConstant = 0.2; });
    this.master.connect(splitter);
    splitter.connect(this.analysers[0], 0);
    splitter.connect(this.analysers[1], 1);
    this.master.connect(ac.destination);
    // mevcut öğeleri bağla
    for (const e of this.pool.values()) if (e.kind === 'audio') this.connectAudio(e);
  }

  connectAudio(entry) {
    if (!this.audioCtx || entry.gain) return;
    try {
      if (entry.el) entry.src = this.audioCtx.createMediaElementSource(entry.el);
      entry.gain = this.audioCtx.createGain();
      entry.fxIn = this.audioCtx.createGain();
      entry.src?.connect(entry.fxIn);
      entry.fxIn.connect(entry.gain).connect(this.master);
      entry.afxKey = '';
    } catch { /* bağlanamadı: öğe sesi doğrudan çalar */ }
  }

  // klip ses efektleri değiştiyse zinciri yeniden kur: fxIn -> [zincir] -> gain
  applyAfx(entry, afx) {
    if (!entry.fxIn) return;
    const key = afxActive(afx) ? JSON.stringify(afx) : '';
    if (entry.afxKey === key) return;
    entry.afxKey = key;
    const ac = this.audioCtx;
    const rebuild = (ok) => {
      if (entry.disposed || entry.afxKey !== key) return;
      try { entry.fxIn.disconnect(); } catch { /* */ }
      if (entry.chain) { try { entry.chain.output.disconnect(); } catch { /* */ } }
      entry.chain = null;
      if (!key) { entry.fxIn.connect(entry.gain); return; }
      entry.chain = buildChain(ac, afx, ok);
      entry.fxIn.connect(entry.chain.input);
      entry.chain.output.connect(entry.gain);
    };
    if (afx?.denoise > 0) ensureWorklet(ac).then(rebuild); else rebuild(false);
  }

  levels() {
    if (!this.analysers.length || !this.playing) return [0, 0];
    return this.analysers.map((a) => {
      const d = new Float32Array(a.fftSize);
      a.getFloatTimeDomainData(d);
      let pk = 0;
      for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > pk) pk = v; }
      return pk;
    });
  }

  mediaMap() { return new Map(store.project.media.map((m) => [m.id, m])); }

  getEntry(key, kind, media, target = null, decoded = false) {
    let e = this.pool.get(key);
    const url = decoded ? media.url : previewUrl(media);
    if (e && e.url === url && e.kind === kind && !!e.decoded === decoded) return e;
    if (e) this.release(key);
    if (media.offline || !url) return null;
    if (decoded) {
      e = { kind, mediaId: media.id, url, decoded: true, gain: null, nodes: new Set(), scheduledUntil: null };
      this.pool.set(key, e);
      this.connectAudio(e);
      return e;
    }
    // Sıcak yedek öğe: aynı dosyayı zaten açmış, çoğu zaman tam bu konumda (ör. bölmeden sonra sol parçanınki).
    // Yeni öğe açmak yükleme + konumlama demek (~0,3–1,5 sn ses boşluğu).
    let bi = -1, bd = Infinity;
    this.spares.forEach((sp, i) => {
      if (sp.url !== url || sp.kind !== kind) return;
      const d = target == null ? 0 : Math.abs(sp.el.currentTime - target);
      if (d < bd) { bd = d; bi = i; }
    });
    if (bi >= 0) {
      e = this.spares.splice(bi, 1)[0];
      this.pool.set(key, e);
      return e;
    }
    e = {};
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.playsInline = true;
    el.preservesPitch = false;
    if (kind === 'video') el.muted = true;
    // her öğeye ayrı adres (aynı sunucu adındaki eşzamanlı istek sınırına takılmasın; ana süreç adı yok sayar)
    el.src = spreadUrl(url, (this._elN = (this._elN || 0) + 1));
    el.addEventListener('seeking', () => { if (!e.seekT) e.seekT = performance.now(); });
    el.addEventListener('seeked', () => { e.seekT = 0; e.reseeks = 0; if (!this.playing) this.requestRender(); });
    el.addEventListener('loadeddata', () => { if (!this.playing) this.requestRender(); });
    Object.assign(e, { el, kind, mediaId: media.id, url, gain: null });
    this.pool.set(key, e);
    if (kind === 'audio') this.connectAudio(e);
    return e;
  }

  destroyEntry(e) {
    e.disposed = true;
    try { e.el?.pause(); e.el?.removeAttribute('src'); e.el?.load(); } catch { /* */ }
    this.stopDecoded(e);
    this.stopBaked(e);
    e.rev?.dispose();
    try { e.src?.disconnect(); e.fxIn?.disconnect(); e.chain?.output.disconnect(); } catch { /* */ }
    try { e.gain?.disconnect(); } catch { /* */ }
  }

  release(id) {
    const e = this.pool.get(id);
    if (!e) return;
    this.destroyEntry(e);
    this.pool.delete(id);
  }

  // Artık gerekmeyen öğeyi kapatmak yerine yedeğe al (aynı dosyayı kullanan yeni klip devralabilir)
  park(id) {
    const e = this.pool.get(id);
    if (!e) return;
    if (e.decoded) { this.release(id); return; }
    this.pool.delete(id);
    try { e.el.pause(); } catch { /* */ }
    this.stopBaked(e);
    e.rev?.dispose(); e.rev = null;
    e.lastSeek = 0; e.seekAt = 0; e.bakeKey = null; e.baked = null;
    this.spares.push(e);
    while (this.spares.length > 6) this.destroyEntry(this.spares.shift());
  }

  dropSpares() { this.spares.forEach((e) => this.destroyEntry(e)); this.spares = []; }

  image(media) {
    let img = this.images.get(media.id);
    if (img && img.src === media.url) return img;
    const cached = store.mediaCache.get(media.id)?.image;
    if (cached) { this.images.set(media.id, cached); return cached; }
    img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => this.requestRender();
    img.src = media.url;
    this.images.set(media.id, img);
    return img;
  }

  // Görünür ve yakındaki klipler (iç içe sekanslar dahil) için öğeleri hazırla, uzak olanları bırak
  syncPool(insts, mm) {
    const keep = new Set();
    const want = [];
    for (const I of insts) {
      const c = I.clip;
      const m = mm.get(c.mediaId);
      if (!m || m.kind === 'image') continue;
      if (I.kind === 'audio' && m.kind !== 'audio' && !m.hasAudio) continue;
      if (I.kind === 'video' && m.kind !== 'video') continue;
      // bitmiş (oynatma kafasının gerisinde kalan) klibin öğeye ihtiyacı yok: devredilebilir
      if (!I.active && I.t >= c.start + c.duration - EPS) continue;
      keep.add(I.key);
      want.push([I, m]);
    }
    // önce boşa çıkanları yedeğe al: yeni klipler (ör. bölmenin sağ parçası) bunları devralır
    for (const id of [...this.pool.keys()]) if (!keep.has(id)) this.park(id);
    for (const [I, m] of want) {
      const c = I.clip;
      const target = srcTimeAt(c, Math.max(c.start, Math.min(I.t, c.start + c.duration)), m);
      const decoded = I.kind === 'audio' && !isRemapped(c) && !this.audioCache.failed.has(m.url);
      const e = this.getEntry(I.key, I.kind, m, target, decoded);
      if (!e) continue;
      // yaklaşan klipleri giriş karesinde beklet
      if (!I.active && e.el?.paused && e.el.readyState >= 1 && !e.el.seeking && Math.abs(e.el.currentTime - target) > 0.05) e.el.currentTime = target;
    }
    return keep;
  }

  // İç sekansın yerel saatini ana zaman çizelgesine bağla.
  audioTiming(I, t, m) {
    let P = store.project, local = t, speed = 1, from = 0, to = Infinity;
    for (const id of I.key.split('/').slice(0, -1)) {
      const c = P.clips.find((c) => c.id === id);
      if (!c || c.reverse || speed <= 0) return null;
      from = Math.max(from, t + (c.start - local) / speed);
      to = Math.min(to, t + (c.start + c.duration - local) / speed);
      const s = speedAt(c, local);
      local = isRemapped(c) ? srcTimeAt(c, local) : c.in + (local - c.start) * c.speed;
      speed *= s;
      P = seqView(P, c, 'audio');
      if (!P) return null;
    }
    const c = I.clip;
    if (!(speed > 0 && c.speed > 0)) return null;
    from = Math.max(from, t + (c.start - local) / speed);
    to = Math.min(to, t + (c.start + c.duration - local) / speed);
    if (m.duration) to = Math.min(to, t + (c.start + (m.duration - c.in) / c.speed - local) / speed);
    return { local, speed, from, to };
  }

  // Beklerken çevreyi, oynatmadan önce ilk saniyeyi çöz.
  prefetchAudio(t, span = 1, around = false) {
    const mm = this.mediaMap();
    const from = around ? Math.max(0, t - span) : t;
    const to = t + span;
    let ready = true;
    for (const I of collectInstances(store.project, from, to - from)) {
      const c = I.clip, m = mm.get(c.mediaId);
      if (I.kind !== 'audio' || isRemapped(c) || !m || m.offline || !m.url || (m.kind !== 'audio' && !m.hasAudio) || this.audioCache.failed.has(m.url)) continue;
      const timing = this.audioTiming(I, t, m);
      if (!timing) continue;
      const a = Math.max(from, timing.from), b = Math.min(to, timing.to);
      if (b <= a) continue;
      const sa = srcTimeAt(c, timing.local + (a - t) * timing.speed, m);
      const sb = srcTimeAt(c, timing.local + (b - t) * timing.speed, m);
      this.audioCache.prefetch(m.url, sa, sb);
      const first = Math.floor(sa / AUDIO_CHUNK), last = Math.max(first, Math.ceil(sb / AUDIO_CHUNK) - 1);
      for (let idx = first; idx <= last; idx++) if (!this.audioCache.get(m.url, idx)) ready = false;
    }
    return ready;
  }

  prefetchPaused(t) {
    if (this._prefetchAt === t) return;
    const wait = 200 - (performance.now() - (this._prefetchTime ?? -Infinity));
    if (wait > 0) {
      if (!this._prefetchWait) this._prefetchWait = setTimeout(() => { this._prefetchWait = null; this.requestRender(); }, wait);
      return;
    }
    this._prefetchAt = t;
    this._prefetchTime = performance.now();
    this.prefetchAudio(t, AUDIO_CHUNK, true);
  }

  stopDecoded(e) {
    for (const node of e.nodes || []) {
      try { node.stop(); } catch { /* */ }
      try { node.disconnect(); } catch { /* */ }
    }
    e.nodes?.clear();
    e.scheduledUntil = null;
    e.pendingChunk = null;
    e.audioVersion = (e.audioVersion || 0) + 1;
  }

  resetDecoded() {
    for (const e of this.pool.values()) if (e.decoded) this.stopDecoded(e);
  }

  resetClock(t) {
    this._t0 = t;
    this._c0 = this.audioCtx?.currentTime ?? 0;
    this._n0 = performance.now();
    this._sm = null;
  }

  // Ses saati (zamanlama için kesin ama parça parça ilerler)
  audioClock() {
    const elapsed = this.audioCtx ? this.audioCtx.currentTime - this._c0 : (performance.now() - this._n0) / 1000;
    return this._t0 + elapsed * this.rate;
  }

  // Oynatma kafası: performans saatiyle akıcı ilerler, ses saatine yavaşça kilitlenir (görüntü titremez)
  clockTime() {
    const now = performance.now();
    const ta = this.audioClock();
    if (!this._sm) { this._sm = { t: ta, n: now }; return ta; }
    const pred = this._sm.t + ((now - this._sm.n) / 1000) * this.rate;
    // ses saati durduysa (ör. çıkış aygıtı değişti) oynatma kafası performans saatiyle devam etsin
    const ct = this.audioCtx?.currentTime;
    if (ct !== this._lastCt) { this._lastCt = ct; this._lastCtAt = now; } else if (now - (this._lastCtAt ?? now) > 250) { this._sm = { t: pred, n: now }; return pred; }
    const err = ta - pred;
    const t = Math.abs(err) > 0.12 ? ta : pred + err * 0.05;
    this._sm = { t, n: now };
    return t;
  }

  scheduleAudio(I, e, m, t) {
    const ac = this.audioCtx;
    const timing = this.audioTiming(I, t, m);
    if (!ac || !e.fxIn || !timing || this.rate <= 0 || timing.to <= t || timing.from > t + LOOKAHEAD) {
      this.stopDecoded(e);
      return false;
    }
    const c = I.clip, speed = c.speed * timing.speed;
    const local = Math.max(c.start, timing.local);
    const g = audioGain(c, local) * I.gain * (store.project.master ?? 1);
    e.gain.gain.setTargetAtTime(g, ac.currentTime, 0.015);
    this.applyAfx(e, c.afx);
    // Blok halinde zamanla: her karede minik düğüm eklemek sınırlarda tık/boşluk riski ve gereksiz yük demek.
    // Önde 0,75 sn'den az kaldığında ~3 sn'lik yeni blok (parça sınırlarında bölünerek) eklenir.
    if (e.scheduledUntil != null && e.scheduledUntil - t > 0.75 && !e.pendingChunk) return true;
    const end = Math.min(t + 3, timing.to, this.endTime());
    let cursor = Math.max(t, timing.from, e.scheduledUntil ?? t);
    while (cursor < end - 1e-7) {
      // Geç çözülen parçayı güncel örnekten başlat.
      cursor = Math.max(cursor, this.audioClock());
      if (cursor >= end) break;
      const source = srcTimeAt(c, timing.local + (cursor - t) * timing.speed, m);
      const edge = Math.round(source / AUDIO_CHUNK) * AUDIO_CHUNK;
      const src = Math.abs(source - edge) < 1e-9 ? edge : source;
      const idx = Math.floor(src / AUDIO_CHUNK);
      const chunk = this.audioCache.get(m.url, idx);
      if (!chunk) {
        this.audioCache.prefetch(m.url, src, srcTimeAt(c, timing.local + (end - t) * timing.speed, m));
        if (e.pendingChunk !== idx) {
          e.pendingChunk = idx;
          const version = e.audioVersion;
          this.audioCache.load(m.url, idx).then((loaded) => {
            if (!loaded || e.audioVersion !== version || this.pool.get(I.key) !== e || !this.playing || this.rate <= 0) return;
            e.pendingChunk = null;
            const now = this.audioClock();
            const next = collectInstances(store.project, now, LOOKAHEAD).find((x) => x.key === I.key);
            if (next) this.scheduleAudio(next, e, m, now); else this.stopDecoded(e);
          });
        }
        break;
      }
      const boundary = Math.min(end, cursor + ((idx + 1) * AUDIO_CHUNK - src) / speed);
      const start = cursor + Math.max(0, chunk.startTime - src) / speed;
      const stop = Math.min(boundary, cursor + (chunk.startTime + chunk.buffer.duration - src) / speed);
      if (stop > start) {
        const node = ac.createBufferSource();
        node.buffer = chunk.buffer;
        node.playbackRate.value = speed * this.rate;
        node.connect(e.fxIn);
        e.nodes.add(node);
        node.onended = () => { e.nodes.delete(node); node.disconnect(); };
        const offset = Math.max(0, src + (start - cursor) * speed - chunk.startTime);
        node.start(this._c0 + (start - this._t0) / this.rate, offset, (stop - start) * speed);
      }
      e.scheduledUntil = boundary;
      cursor = boundary;
    }
    return true;
  }

  // ---------- hız eşlemeli ses (rampa/ters) ----------
  // klibin kaynak aralığını çöz (rampa/ters ses için)
  mediaAudio(m, c) {
    const a = c.in - 0.1, b = c.in + srcSpan(c) + 0.1;
    return decodeSegment(m.url, a, b).catch(() => null);
  }
  playBaked(e, c, m, local) {
    if (!this.audioCtx || !e.gain) return;
    const key = `${c.start}|${c.in}|${c.duration}|${c.speed}|${c.reverse}|${JSON.stringify(c.kf?.speed || null)}`;
    if (e.bakeKey !== key) {
      this.stopBaked(e);
      e.bakeKey = key; e.baked = null;
      this.mediaAudio(m, c).then((buf) => { if (buf && e.bakeKey === key) e.baked = bakeClipAudio(c, buf, m.duration); });
      return;
    }
    if (!e.baked) return;
    const now = this.audioCtx.currentTime;
    if (e.node) {
      const expected = e.nodeLocal + (now - e.nodeAt);
      if (Math.abs(expected - local) < 0.15) return;
      this.stopBaked(e, true);
    }
    const n = this.audioCtx.createBufferSource();
    n.buffer = e.baked;
    n.connect(e.fxIn || e.gain);
    n.start(0, clamp(local, 0, e.baked.duration));
    e.node = n; e.nodeAt = now; e.nodeLocal = local;
  }
  stopBaked(e, keepKey = false) {
    if (e.node) { try { e.node.stop(); e.node.disconnect(); } catch { /* */ } e.node = null; }
    if (!keepKey && !e.bakeKey) e.baked = null;
  }

  requestRender() {
    if (this.playing || this._renderQueued) return;
    this._renderQueued = true;
    requestAnimationFrame(() => { this._renderQueued = false; if (!this.playing) this.renderAt(store.playhead, false); });
  }

  resize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
      this.requestRender();
    }
  }

  // Bekçi: konumlama 1,2 sn'den uzun sürerse yeniden iste, yine olmazsa öğeyi yeniden oluştur
  watchdog() {
    const now = performance.now();
    for (const [key, e] of this.pool) {
      if (!e.el?.seeking || !e.seekT || now - e.seekT < 1200) continue;
      e.reseeks = (e.reseeks || 0) + 1;
      if (e.reseeks > 2) { this.release(key); continue; }
      e.seekT = now;
      const t = e.el.currentTime;
      try { e.el.currentTime = t + 0.001; } catch { /* */ }
    }
  }

  renderAt(t, playing) {
    this.watchdog();
    const P = store.project;
    const mm = this.mediaMap();
    const layers = layersAt(P, t, mm);
    const insts = collectInstances(P, t, LOOKAHEAD);
    this.syncPool(insts, mm);
    const fps = P.settings.fps;
    const live = new Set();
    if (!playing && !this._prerolling) this.prefetchPaused(t);

    for (const I of insts) {
      const c = I.clip;
      const e = this.pool.get(I.key);
      if (!e) continue;
      const m = mm.get(c.mediaId);
      if (e.decoded) {
        if (playing && this.playing && this.rate > 0) {
          if (this.scheduleAudio(I, e, m, t)) live.add(I.key);
        } else this.stopDecoded(e);
        continue;
      }
      if (!I.active) continue;
      live.add(I.key);
      if (I.kind === 'video') {
        if (c.reverse && playing) {
          // ters oynatma: video öğesi geriye oynayamaz; kareler pencereli çözücüden gelir
          if (!e.el.paused) e.el.pause();
          if (!e.rev) e.rev = new WindowSource(m.url, { maxW: 640, win: 1, keep: 3 });
          e.rev.prefetch(srcTimeAt(c, I.t, m));
        } else this.syncElement(e, srcTimeAt(c, I.t, m), speedAt(c, I.t), playing, fps);
        continue;
      }
      // ses
      const remap = isRemapped(c);
      if (this._prerolling && !remap) { this.syncElement(e, srcTimeAt(c, I.t, m), c.speed, false, fps); continue; }
      if (!playing) {
        if (!e.el.paused) e.el.pause();
        this.stopBaked(e);
        // duraklatılmışken de konumla: oynat'a basınca konumlama beklenmesin
        if (!remap) this.syncElement(e, srcTimeAt(c, I.t, m), c.speed, false, fps);
        continue;
      }
      const g = audioGain(c, I.t) * I.gain * (P.master ?? 1);
      if (e.gain) e.gain.gain.setTargetAtTime(g, this.audioCtx.currentTime, 0.015);
      else e.el.volume = clamp(g, 0, 1);
      this.applyAfx(e, c.afx);
      if (remap) {
        // hız rampası / ters: önceden hesaplanmış ses tamponu çalınır
        if (!e.el.paused) e.el.pause();
        this.playBaked(e, c, m, I.t - c.start);
      } else {
        this.stopBaked(e);
        this.syncElement(e, srcTimeAt(c, I.t, m), c.speed, true, fps, 0.12);
      }
    }
    // etkin olmayan öğeleri durdur
    for (const [key, e] of this.pool) if (!live.has(key)) { if (e.el && !e.el.paused) e.el.pause(); this.stopBaked(e); if (e.decoded) this.stopDecoded(e); }

    // Yeni yüklenen bir video henüz kare vermediyse siyah kare yerine önceki kareyi koru
    const waiting = layers.some((L) => {
      if (!L.clip || L.clip.type !== 'media') return false;
      const m = mm.get(L.clip.mediaId);
      if (!m || m.offline || m.kind !== 'video') return false;
      const e = this.pool.get(L.clip.id);
      if (e && e.rev && playing && L.clip.reverse) return !e.rev.frameAt(L.srcTime) && e.el.readyState < 2;
      return !e || e.el.readyState < 2;
    });
    if (waiting) {
      const now = performance.now();
      if (this._holdSince == null) this._holdSince = now;
      if (now - this._holdSince < 1500) {
        if (!playing) setTimeout(() => this.requestRender(), 120);
        this.onFrame?.(t, layers);
        return;
      }
    }
    this._holdSince = null;
    const W = this.canvas.width, H = this.canvas.height;
    drawFrame(this.ctx, W, H, P, t, layers, (L) => {
      const m = mm.get(L.clip.mediaId);
      if (!m || m.offline) return { offline: true };
      if (m.kind === 'image') { const img = this.image(m); return img.complete && img.naturalWidth ? { el: img, w: img.naturalWidth, h: img.naturalHeight } : null; }
      const e = this.pool.get(L.poolKey || L.clip.id);
      if (e && e.rev && playing && L.clip.reverse) {
        const fc = e.rev.frameAt(L.srcTime);
        if (fc) return { el: fc, w: fc.width, h: fc.height };
      }
      if (!e || e.el.readyState < 2) return null;
      return { el: e.el, w: e.el.videoWidth, h: e.el.videoHeight };
    });
    if (layers.length === 0 && P.clips.length === 0) this.drawEmpty(W, H);
    if (MC.allAngles) this.drawMulticamGrid(t, mm, playing);
    this.onFrame?.(t, layers);
  }

  // Çok kameralı ızgara: oynatma kafasındaki çok kameralı klibin tüm açıları
  drawMulticamGrid(t, mm, playing) {
    const P = store.project;
    const vts = store.videoTracks();
    let c = null;
    for (let i = vts.length - 1; i >= 0 && !c; i--) c = P.clips.find((x) => x.trackId === vts[i].id && x.multicam && t >= x.start - EPS && t < x.start + x.duration - EPS) || null;
    const ctx = this.ctx, W = this.canvas.width, H = this.canvas.height;
    this.mcLayout = null;
    if (!c) return;
    const all = seqView(P, c, 'video', true);
    if (!all) return;
    const angles = all.tracks.filter((x) => x.kind === 'video');
    const n = angles.length, cols = n <= 1 ? 1 : n <= 4 ? 2 : 3, rows = Math.ceil(n / cols);
    const tw = W / cols, th = H / rows;
    const ti = srcTimeAt(c, t);
    if (!this.tile || this.tile.width !== Math.round(tw) || this.tile.height !== Math.round(th)) { this.tile = document.createElement('canvas'); this.tile.width = Math.round(tw); this.tile.height = Math.round(th); }
    const tctx = this.tile.getContext('2d');
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    angles.forEach((tr, i) => {
      const view = { ...all, tracks: [tr], clips: all.clips.filter((k) => k.trackId === tr.id) };
      const pk = c.id + '/';
      const layers = layersAt(view, ti, mm).map((L) => (L.clip ? { ...L, poolKey: pk + L.clip.id } : L));
      drawFrame(tctx, this.tile.width, this.tile.height, view, ti, layers, (L) => {
        const m = mm.get(L.clip.mediaId);
        const e = this.pool.get(L.poolKey);
        if (!m || !e || e.el.readyState < 2) return null;
        return { el: e.el, w: e.el.videoWidth, h: e.el.videoHeight };
      });
      const x = (i % cols) * tw, y = Math.floor(i / cols) * th;
      ctx.drawImage(this.tile, x, y, tw, th);
      const on = (c.angle || 0) === i;
      ctx.lineWidth = on ? Math.max(3, W / 300) : 1;
      ctx.strokeStyle = on ? (playing ? '#ff3b3b' : '#ffd34d') : 'rgba(255,255,255,0.25)';
      ctx.strokeRect(x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, tw - ctx.lineWidth, th - ctx.lineWidth);
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      const fs = Math.max(11, Math.round(H / 28));
      ctx.font = `600 ${fs}px "Segoe UI", sans-serif`;
      const label = `${i + 1}  ${tr.name}`;
      ctx.fillRect(x + 6, y + 6, ctx.measureText(label).width + 12, fs + 8);
      ctx.fillStyle = '#fff'; ctx.textBaseline = 'top'; ctx.fillText(label, x + 12, y + 10);
    });
    ctx.restore();
    this.mcLayout = { cols, rows, n };
  }

  drawEmpty(W, H) {
    const c = this.ctx;
    c.save();
    c.fillStyle = '#5f6470';
    c.font = `${Math.round(H * 0.035)}px "Segoe UI", sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText('Medyayı zaman çizelgesine sürükleyin', W / 2, H / 2);
    c.restore();
  }

  syncElement(e, srcTime, speed, playing, fps, tol = 0.2) {
    const el = e.el;
    if (el.readyState < 1) return;
    if (playing && this.rate > 0) {
      const base = clamp(speed * this.rate, 0.0625, 16);
      const drift = el.currentTime - srcTime; // + : öğe ileride
      const now = performance.now();
      // büyük kayma: seyrek ve yalnızca önceki konumlama bittiyse atla (sürekli seek sesi tamamen susturur)
      const hard = Math.max(0.6, tol * this.rate * 3);
      if (Math.abs(drift) > hard && !el.seeking && (!e.lastSeek || now - e.lastSeek > 800)) {
        // konumlama gecikmesini (ölçülen) telafi ederek ileri atla
        if (!e.seekHook) { e.seekHook = true; el.addEventListener('seeked', () => { if (e.seekAt) { e.seekLat = clamp((performance.now() - e.seekAt) / 1000, 0.02, 2); e.seekAt = 0; } }); }
        el.currentTime = srcTime + (e.seekLat ?? 0.12) * base;
        e.lastSeek = now; e.seekAt = now;
      }
      // küçük kayma: hızı hafifçe ayarlayarak yakala
      let r = base;
      if (Math.abs(drift) > 0.02 && Math.abs(drift) <= hard) r = base * clamp(1 - drift * 0.5, 0.92, 1.08);
      if (Math.abs(el.playbackRate - r) > 0.002) el.playbackRate = r;
      if (el.paused) el.play().catch(() => {});
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - srcTime) > 0.5 / fps && !el.seeking) el.currentTime = srcTime + 0.0001;
    }
  }

  // ---------- taşıma ----------
  play(rate = 1) {
    this.ensureAudio();
    this.resetDecoded();
    this.rate = rate;
    const end = this.endTime();
    if (rate > 0 && store.playhead >= end - EPS) store.setPlayhead(this.startTime());
    if (this.playing) { this.resetClock(store.playhead); return; }
    this.playing = true;
    this.resetClock(store.playhead);
    store.emit('transport', true);
    // Ön hazırlık: ilk ses parçaları ve görüntü hazır olana kadar saati beklet.
    const tStart = performance.now();
    if (rate > 0) this.prefetchAudio(store.playhead);
    const go = () => {
      if (!this.playing) return;
      const startAt = store.playhead;
      const mm = this.mediaMap();
      this._prerolling = true;
      try { this.renderAt(startAt, false); } finally { this._prerolling = false; }
      const audioReady = this.rate <= 0 || this.prefetchAudio(startAt);
      // görüntü en fazla 0,3 sn beklenir (o sırada son kare ekranda kalır); ses hazır olmadan saat başlamaz
      const videoWaitOver = performance.now() - tStart > 300;
      const ready = audioReady && (videoWaitOver || collectInstances(store.project, startAt, 0).filter((I) => I.active).every((I) => {
        const e = this.pool.get(I.key), m = mm.get(I.clip.mediaId);
        if (!e || !m) return true;
        if (e.decoded) return true;
        if ((I.kind === 'video' && I.clip.reverse) || (I.kind === 'audio' && isRemapped(I.clip))) return true;
        const target = srcTimeAt(I.clip, I.t, m);
        return e.el.readyState >= 3 && !e.el.seeking && Math.abs(e.el.currentTime - target) < 0.06;
      }));
      if ((!ready || this.audioCtx?.state === 'suspended') && performance.now() - tStart < 1500) { this._wait = setTimeout(go, 15); return; }
      this.resetClock(store.playhead);
      this.renderAt(store.playhead, this.rate > 0);
      this._raf = requestAnimationFrame(loop);
    };
    const loop = () => {
      if (!this.playing) return;
      let t = this.clockTime();
      const endT = this.endTime();
      if (this.rate > 0 && t >= endT) {
        if (this.loop) { this.resetDecoded(); this.resetClock(this.startTime()); t = this._t0; }
        else { store.setPlayhead(endT); this.pause(); return; }
      }
      if (this.rate < 0 && t <= 0) { store.setPlayhead(0); this.pause(); return; }
      store.playhead = Math.max(0, t);
      this._advancing = true;
      try { store.emit('playhead', store.playhead); } finally { this._advancing = false; }
      this.renderAt(store.playhead, this.rate > 0);
      this._raf = requestAnimationFrame(loop);
    };
    go();
  }

  startTime() { const P = store.project; return P.inPoint != null && this.loop ? P.inPoint : 0; }
  endTime() {
    const P = store.project;
    const d = store.duration();
    if (P.outPoint != null && P.outPoint > store.playhead - EPS) return Math.min(P.outPoint, Math.max(d, P.outPoint));
    return d;
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.rate = 1;
    cancelAnimationFrame(this._raf);
    clearTimeout(this._wait);
    for (const e of this.pool.values()) { e.el?.pause(); this.stopBaked(e, true); if (e.decoded) this.stopDecoded(e); }
    store.setPlayhead(store.playhead);
    store.emit('transport', false);
    this.requestRender();
  }

  toggle() { this.playing ? this.pause() : this.play(1); }

  shuttle(dir) {
    if (dir === 0) return this.pause();
    if (!this.playing || Math.sign(this.rate) !== dir) return this.play(dir);
    const next = clamp(Math.abs(this.rate) * 2, 1, 8) * dir;
    this.play(next);
  }

  // Kare yakalama (anlık görüntü)
  snapshotBlob() {
    return new Promise((r) => this.canvas.toBlob(r, 'image/png'));
  }
}
