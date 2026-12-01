/*
 * Video Seekbar Preview: content script.
 *
 * Runs in every frame (all_frames + match_about_blank). Each frame's copy
 * handles the <video> elements in its own document, including ones nested in
 * shadow roots. When it can, it also adopts same-origin child frames that no
 * script has claimed yet. While the user hovers (mouse) or touches/drags
 * (touch) a video's seekbar, it shows a small floating thumbnail of the frame
 * at that position plus its timestamp.
 *
 * Overview of the parts below:
 *   CONFIG          tunables
 *   Seekbar finding known player selectors, then generic heuristics, then a
 *                   "bottom band" over the video (for native controls)
 *   FrameGrabber    a clone <video> per video that seeks without touching the
 *                   visible player. The clone lives in the preview's shadow
 *                   root (mobile browsers often won't decode an off-DOM video).
 *   PreviewUI       one closed-shadow-DOM overlay per document. The thumbnail
 *                   is the clone <video> itself, not a canvas, so a tainted or
 *                   hardware-decoded frame still displays.
 *   TrackedVideo    per-video state: seekbar lookup + hit zone + grabber
 *   DocController   per-document discovery (deep walk + MutationObserver)
 *                   and the pointer/touch listeners
 *
 * Ground rules: listeners are passive and capture-phase, and we never call
 * preventDefault/stopPropagation, so the page's own seeking keeps working
 * exactly as before. The preview has pointer-events: none.
 */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Configuration                                                       */
  /* ------------------------------------------------------------------ */

  const CONFIG = {
    enabled: true,
    debug: true,               // 0.1.4: on for the HLS / MediaSource test (HUD + console). Set false to hide.

    thumbWidth: 160,           // CSS px; never scaled by devicePixelRatio
    maxThumbHeight: 120,       // CSS px cap, so a portrait source stays compact

    // Native controls (video.controls === true): the browser's seekbar lives in
    // an inaccessible UA shadow tree, so the bottom band of the video counts
    // as "the seekbar". The scrubber doesn't span the full width: the play
    // button sits left of it, and the time label, mute and fullscreen buttons
    // sit right of it. These insets were measured by clicking along Firefox
    // 161's native controls and reading back currentTime. Firefox switches to
    // its touch layout when navigator.appVersion contains "Android", the same
    // test used below. Accurate to roughly 10-25 px depending on video width.
    nativeBandPx: 44,
    nativeInsets: {
      desktop: { left: 54, right: 150 },
      android: { left: 66, right: 185 }
    },

    // Custom players where no seekbar element was found: use the same bottom
    // band over the video. Skipped for decorative loop+muted videos.
    fallbackBand: true,
    fallbackBandPx: 48,

    // Vidstack (and similar) lets a coarse-pointer user seek by swiping
    // horizontally on the video surface, not only on the thin time slider.
    // After this much horizontal movement, and more horizontal than vertical,
    // the preview follows that gesture. 20 px matches Vidstack's own threshold.
    surfaceScrubPx: 20,

    // Extra vertical hit area around a found seekbar (thin bars are hard to hit).
    mouseSlopPx: 14,
    touchSlopPx: 28,

    hoverDelayMs: 60,          // mouse must rest on the seekbar this long before showing
    mouseHideDelayMs: 120,     // hide after the mouse leaves the seekbar
    touchHideDelayMs: 700,     // keep the preview briefly after the finger lifts

    maxBucketSec: 10,          // frames are cached per time bucket:
    minBucketSec: 0.25,        //   clamp(duration / 200, min, max) seconds
    cacheSize: 40,             // thumbnails kept per video (LRU)
    seekTimeoutMs: 4000,       // a clone seek that never finishes counts as a failure
    hlsSeekTimeoutMs: 8000,    // first HLS segment can be slower than a file seek
    maxSeekFailures: 3,        // ...after this many, switch that video to label-only
    cloneIdleMs: 30000,        // release the hidden clone after this much inactivity
    useFastSeek: false,        // true = keyframe seeks (faster, less exact frames)

    scanThrottleMs: 700,       // minimum gap between DOM rescans (grows on heavy pages)
    adoptFrameAfterMs: 2000,   // see DocController.maybeAdoptFrame
    minVideoWidth: 120         // ignore tiny videos (ads, avatars)
  };

  const log = (...args) => { if (CONFIG.debug) console.debug('[vsp]', ...args); };

  // Shown in the on-screen HUD. Keep in sync with manifest.json.
  const EXT_VERSION = '0.1.4';


  // Marks a document as handled so a parent frame's script and the frame's
  // own script never both manage it (that would mean two previews).
  const CLAIM_ATTR = 'data-vsp-claimed';

  const NATIVE_INSETS = navigator.appVersion.includes('Android') ? CONFIG.nativeInsets.android : CONFIG.nativeInsets.desktop;
  const NO_INSETS = { left: 0, right: 0 };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));


  /** Aspect ratio of a media element, then of a fallback, then 16:9. */
  function mediaAspect(el, fallback) {
    for (const v of [el, fallback]) {
      if (v && v.videoWidth > 0 && v.videoHeight > 0) return v.videoWidth / v.videoHeight;
    }
    return 16 / 9;
  }

  /**
   * CSS-pixel size of the thumbnail. Width is at most thumbWidth, height is
   * at most maxThumbHeight, and the aspect ratio is preserved. devicePixelRatio
   * is never applied: the clone is a real <video>, not a canvas backing store.
   */
  function thumbCssSize(aspect) {
    const maxW = CONFIG.thumbWidth;
    const maxH = CONFIG.maxThumbHeight;
    let w = maxW;
    let h = w / aspect;
    if (h > maxH) { h = maxH; w = h * aspect; }
    return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
  }


  /** 75.4 -> "1:15", 3725 -> "1:02:05" (hours shown when the video is >= 1 h). */
  function formatTime(sec, duration) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return (h > 0 || duration >= 3600)
      ? `${h}:${String(m).padStart(2, '0')}:${ss}`
      : `${m}:${ss}`;
  }

  /* ------------------------------------------------------------------ */
  /* Seekbar finding                                                     */
  /* ------------------------------------------------------------------ */

  // Seekbars of well-known players, most specific (the actual rail) first.
  // Order matters: they're tried one by one, because a combined selector list
  // would return matches in document order (a padded wrapper before its rail).
  // archive.org uses JW Player inside the open shadow root of its <play-av>
  // web component; its rail is .jw-slider-time > .jw-slider-container.
  const KNOWN_SEEKBARS = [
    '.jw-slider-time .jw-slider-container', // JW Player (archive.org)
    '.jw-slider-time',
    '.vjs-progress-holder',                 // video.js
    '.vjs-progress-control',
    '.ytp-progress-bar',                    // YouTube
    '.plyr__progress input[type="range"]',  // Plyr
    '.plyr__progress',
    '.mejs__time-total', '.mejs-time-total',// MediaElement.js
    '.shaka-seek-bar',                      // Shaka Player
    '.fp-timeline',                         // Flowplayer
    '.bmpui-seekbar',                       // Bitmovin
    '.vds-time-slider',                     // Vidstack
    '[data-media-time-slider]',
    'media-time-slider',
    'media-time-range',                     // media-chrome
    '.dplayer-bar-wrap',                    // DPlayer
    '.art-control-progress'                 // ArtPlayer
  ];

  // Generic candidates when no known player matched. Attribute selectors with
  // the `i` flag are case-insensitive.
  const GENERIC_SEEKBARS = [
    '[role="slider"]', 'input[type="range"]',
    '[class*="seek" i]', '[class*="progress" i]', '[class*="scrub" i]', '[class*="timeline" i]',
    '[aria-label*="seek" i]', '[aria-label*="progress" i]', '[aria-label*="timeline" i]',
    '[aria-label*="scrub" i]', '[aria-label*="position" i]'
  ].join(',');

  const NOT_A_SEEKBAR = /volume|brightness|speed|rate|zoom|quality|caption|subtitle|playlist|upload|download/i;

  /** Next ancestor, crossing shadow-root boundaries (shadow root -> its host). */
  function parentOrHost(node) {
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode();
    return root && root.host ? root.host : null;
  }

  /**
   * Is `el` plausibly the seekbar of a video whose box is `vr`?
   * It must be wide (relative to the video), overlap it horizontally, and sit
   * on top of, or just below, the video.
   */
  function plausibleSeekbar(el, vr) {
    const r = el.getBoundingClientRect();
    if (r.width < Math.min(vr.width * 0.3, 200) || r.height > 80) return false;
    if (r.right < vr.left || r.left > vr.right) return false;
    const cy = r.top + r.height / 2;
    return cy >= vr.top - 20 && cy <= vr.bottom + 100;
  }

  function looksLikeSeekbar(el) {
    const text = `${el.getAttribute('class') || ''} ${el.getAttribute('aria-label') || ''} ${el.id || ''}`;
    if (NOT_A_SEEKBAR.test(text)) return false;
    // A generic [role=slider]/range input only counts if something names it a
    // seek/progress control (otherwise it's probably a volume slider).
    if (el.matches('[role="slider"], input[type="range"]') &&
        !/seek|progress|scrub|timeline|time|position/i.test(text)) return false;
    return true;
  }

  /** Nearest Vidstack (or media-chrome) player root, crossing shadow hosts. */
  function closestPlayer(video) {
    let node = video;
    for (let i = 0; i < 12 && node; i++, node = parentOrHost(node)) {
      if (node.nodeType !== 1 || !node.hasAttribute) continue;
      if (node.hasAttribute('data-media-player') ||
          node.localName === 'media-player') return node;
    }
    return null;
  }

  /** Vidstack's thumbnail helper <video> inside the slider preview. */
  function isHelperPreviewVideo(el) {
    let node = el;
    for (let i = 0; i < 8 && node; i++, node = parentOrHost(node)) {
      if (node.nodeType !== 1) continue;
      const cls = node.getAttribute && (node.getAttribute('class') || '');
      if (/vds-slider-video|vds-slider-preview|vds-slider-thumbnail|vds-thumbnail/.test(cls)) return true;
    }
    return false;
  }

  /** Our own staging / preview <video>, which must never be tracked as a page video. */
  function isOwnPreviewVideo(el) {
    if (!el) return false;
    try { if (el.hasAttribute && el.hasAttribute('data-vsp-clone')) return true; } catch (_) { /* ignore */ }
    let node = el;
    for (let i = 0; i < 8 && node; i++, node = parentOrHost(node)) {
      if (node.nodeType !== 1) continue;
      const name = node.localName;
      if (name === 'vsp-preview' || name === 'vsp-debug') return true;
    }
    return false;
  }

  /** True when `el` is (or is inside) a Vidstack / media-chrome time slider. */
  function isTimeSlider(el) {
    return !!(el && el.matches && (
      el.matches('.vds-time-slider, [data-media-time-slider], media-time-slider, media-time-range') ||
      el.closest('.vds-time-slider, [data-media-time-slider], media-time-slider, media-time-range')
    ));
  }

  /**
   * Find the seekbar element for `video`: climb from the video toward the
   * player container (crossing shadow hosts) and query each ancestor. Stop
   * once ancestors get much bigger than the video, which means we've left the
   * player. Known selectors win, then generic ones, preferring the widest.
   */
  function findSeekbar(video) {
    const vr = video.getBoundingClientRect();
    if (vr.width < 2) return null;
    let generic = null;
    let node = parentOrHost(video);
    for (let depth = 0; node && depth < 8; depth++, node = parentOrHost(node)) {
      const ar = node.getBoundingClientRect();
      if (depth > 0 && (ar.width > vr.width * 1.25 + 40 || ar.height > vr.height * 1.6 + 120)) break;
      for (const sel of KNOWN_SEEKBARS) {
        for (const el of node.querySelectorAll(sel)) {
          if (plausibleSeekbar(el, vr)) return el;
        }
      }
      if (!generic) {
        let best = null;
        let bestWidth = 0;
        for (const el of node.querySelectorAll(GENERIC_SEEKBARS)) {
          if (!looksLikeSeekbar(el) || !plausibleSeekbar(el, vr)) continue;
          const w = el.getBoundingClientRect().width;
          if (w > bestWidth) { best = el; bestWidth = w; }
        }
        generic = best;
      }
    }
    return generic;
  }

  /* ------------------------------------------------------------------ */
  /* Media discovery: recover HLS/DASH/thumbnail URLs behind a blob: src  */
  /* ------------------------------------------------------------------ */

  function urlForHud(url) {
    if (!url) return '-';
    try {
      const u = new URL(url, document.baseURI || location.href);
      return u.host + u.pathname;
    } catch (_) {
      return String(url).split('?')[0].replace(/^https?:\/\//, '');
    }
  }

  function kindOfUrl(url) {
    if (window.__vspHook && typeof window.__vspHook.kindOf === 'function') {
      return window.__vspHook.kindOf(url);
    }
    if (!url) return null;
    const u = String(url).split('#')[0];
    if (/\.m3u8(?:$|\?)/i.test(u)) return 'hls';
    if (/\.mpd(?:$|\?)/i.test(u)) return 'dash';
    if (/\.vtt(?:$|\?)/i.test(u) && /thumb|sprite|storyboard|preview/i.test(u)) return 'thumbs';
    return null;
  }

  /**
   * Fetch a URL with the page's own fetch when Firefox's wrappedJSObject is
   * available, so cookies, the Referer, and CORS match the player. Fall back
   * to the content-script fetch if that throws.
   */
  function pageFetch(url, asText) {
    const creds = { method: 'GET', credentials: 'include', mode: 'cors' };
    const isolated = () => fetch(url, creds).then((res) => {
      if (!res.ok) throw new Error('http ' + res.status);
      return asText ? res.text() : res.arrayBuffer();
    });
    const intoHere = (data) => {
      if (asText) return String(data);
      // Copy a page-world ArrayBuffer into this compartment so hls.js can parse it.
      const raw = (data && data.wrappedJSObject) ? data.wrappedJSObject : data;
      const src = new Uint8Array(raw);
      const out = new Uint8Array(src.byteLength);
      out.set(src);
      return out.buffer;
    };
    try {
      const w = window.wrappedJSObject;
      if (w && typeof w.Function === 'function') {
        const body = asText
          ? 'return fetch(u,{method:"GET",credentials:"include",mode:"cors"}).then(function(r){if(!r.ok)throw new Error("http "+r.status);return r.text();});'
          : 'return fetch(u,{method:"GET",credentials:"include",mode:"cors"}).then(function(r){if(!r.ok)throw new Error("http "+r.status);return r.arrayBuffer();});';
        const fn = new w.Function('u', body);
        return Promise.resolve(fn(url)).then(intoHere).catch((err) => {
          log('page fetch failed, retrying isolated', urlForHud(url), err && err.message);
          return isolated();
        });
      }
    } catch (err) {
      log('page fetch threw', err && err.message);
    }
    return isolated();
  }

  /** hls.js loader that uses pageFetch so the page's cookies and tokens still work. */
  class PageHlsLoader {
    constructor(config) {
      this.config = config || {};
      this.stats = {
        aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 }
      };
      this.callbacks = null;
      this.context = null;
      this._gen = 0;
    }
    load(context, config, callbacks) {
      this.context = context;
      this.callbacks = callbacks;
      this.stats.loading.start = performance.now();
      this.stats.aborted = false;
      this._gen += 1;
      const gen = this._gen;
      const url = context.url;
      if (window.__vspHook && window.__vspHook.record) window.__vspHook.record(url);
      const asText = context.responseType !== 'arraybuffer';
      pageFetch(url, asText).then((data) => {
        if (this.stats.aborted || gen !== this._gen) return;
        this.stats.loading.first = this.stats.loading.first || performance.now();
        this.stats.loading.end = performance.now();
        const len = data && (data.byteLength != null ? data.byteLength : (data.length || 0));
        this.stats.loaded = len;
        this.stats.total = len;
        callbacks.onSuccess({ url, data }, this.stats, context, null);
      }).catch((err) => {
        if (this.stats.aborted || gen !== this._gen) return;
        this.stats.loading.end = performance.now();
        callbacks.onError({ code: 0, text: String((err && err.message) || err) }, context, null);
      });
    }
    abort() {
      this._gen += 1;
      this.stats.aborted = true;
      if (this.callbacks && this.callbacks.onAbort) {
        try { this.callbacks.onAbort(this.stats, this.context, null); } catch (_) { /* ignore */ }
      }
    }
    destroy() { this.abort(); this.callbacks = null; }
  }

  function parseVttTime(stamp) {
    const p = String(stamp).trim().split(':');
    let h = 0, m = 0, sec = 0;
    if (p.length === 3) { h = +p[0]; m = +p[1]; sec = +p[2]; }
    else if (p.length === 2) { m = +p[0]; sec = +p[1]; }
    else sec = +p[0];
    return h * 3600 + m * 60 + sec;
  }

  function parseVttThumbs(text, baseUrl) {
    const cues = [];
    const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!/-->/.test(lines[i])) continue;
      const m = lines[i].match(/((?:\d+:)?\d+:\d+(?:\.\d+)?)\s*-->\s*((?:\d+:)?\d+:\d+(?:\.\d+)?)/);
      if (!m) continue;
      const start = parseVttTime(m[1]);
      const end = parseVttTime(m[2]);
      let payload = '';
      i += 1;
      while (i < lines.length && lines[i].trim()) { payload += lines[i].trim(); i += 1; }
      payload = payload.replace(/^<|>$/g, '');
      if (!payload) continue;
      let src = payload, xywh = null;
      const hash = payload.indexOf('#xywh=');
      if (hash >= 0) {
        src = payload.slice(0, hash).trim();
        xywh = payload.slice(hash + 6).split(',').map(Number);
        if (xywh.length !== 4 || xywh.some((n) => !Number.isFinite(n))) xywh = null;
      }
      try { src = new URL(src, baseUrl).href; } catch (_) { /* keep raw */ }
      cues.push({ start, end, src, xywh });
    }
    return cues;
  }

  function discoverForVideo(video) {
    const hls = [], dash = [], thumbs = [];
    const add = (url) => {
      if (!url || typeof url !== 'string') return;
      if (url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('javascript:')) return;
      const k = kindOfUrl(url);
      if (k === 'hls') hls.push(url);
      else if (k === 'dash') dash.push(url);
      else if (k === 'thumbs') thumbs.push(url);
    };
    try { if (window.__vspHook && window.__vspHook.scanPerformance) window.__vspHook.scanPerformance(); } catch (_) { /* ignore */ }
    const hook = window.__vspHook;
    if (hook) {
      (hook.urls || []).forEach((x) => add(x.url));
      (hook.thumbs || []).forEach((x) => add(x.url));
    }
    const inspect = (el) => {
      if (!el || !el.getAttribute) return;
      ['src', 'data-src', 'data-hls', 'data-thumbnails', 'thumbnails', 'href'].forEach((a) => {
        try { add(el.getAttribute(a)); } catch (_) { /* ignore */ }
      });
      try { if (typeof el.src === 'string') add(el.src); } catch (_) { /* ignore */ }
    };
    inspect(video);
    if (video && video.querySelectorAll) {
      const nodes = video.querySelectorAll('source, track, [src], [data-src], [data-thumbnails]');
      for (let i = 0; i < nodes.length; i++) inspect(nodes[i]);
    }
    const root = closestPlayer(video);
    if (root) {
      inspect(root);
      try {
        const raw = root.wrappedJSObject || root;
        if (raw && typeof raw.src === 'string') add(raw.src);
        const state = raw && raw.$state;
        if (state) {
          try {
            const s = state.src;
            const val = typeof s === 'function' ? s() : s;
            if (typeof val === 'string') add(val);
            else if (val && typeof val.src === 'string') add(val.src);
          } catch (_) { /* ignore */ }
          try {
            const t = state.thumbnails;
            const val = typeof t === 'function' ? t() : t;
            if (typeof val === 'string') add(val);
          } catch (_) { /* ignore */ }
        }
      } catch (_) { /* ignore */ }
      if (root.querySelectorAll) {
        const nodes = root.querySelectorAll(
          'source, track, [src], [data-src], [data-thumbnails], .vds-thumbnail, media-thumbnail, media-slider-thumbnail'
        );
        for (let i = 0; i < nodes.length; i++) inspect(nodes[i]);
      }
    }
    const prefer = (list) => {
      if (!list.length) return null;
      const uniq = [];
      for (let i = 0; i < list.length; i++) if (uniq.indexOf(list[i]) < 0) uniq.push(list[i]);
      const master = uniq.filter((u) => /master|index|playlist|manifest/i.test(u));
      return master[0] || uniq[0];
    };
    return { hls: prefer(hls), dash: prefer(dash), thumbs: prefer(thumbs) };
  }

  function getHlsCtor() {
    if (typeof Hls !== 'undefined' && Hls) return Hls;
    if (typeof window !== 'undefined' && window.Hls) return window.Hls;
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* FrameGrabber: clone video, mounted in the preview so it can decode    */
  /* ------------------------------------------------------------------ */

  /**
   * Produces thumbnails for one video without touching it. Seeking the
   * visible video would interrupt playback and fire seek events the page
   * reacts to, so we load the same URL into a second, muted <video> and
   * seek that one instead.
   *
   * The clone is attached inside the preview's closed shadow root. An
   * off-DOM or display:none <video> often never decodes on Firefox for
   * Android, and drawImage of a hardware-decoded frame can return a black
   * bitmap even after 'seeked'. Showing the clone element itself avoids
   * both problems, and still works when the canvas would be tainted
   * (cross-origin media without CORS).
   *
   * Only the most recently requested time is processed: while a seek is in
   * flight, newer requests overwrite `pendingKey`, and when a frame is
   * actually presented we jump straight to the latest one.
   *
   * Modes:
   *   'auto'  - try to show frames from the clone
   *   'label' - capture impossible here (MediaSource, MediaStream, DRM, the
   *             clone failing to load, or seeks timing out);
   *             the UI shows only the time.
   *
   * Cross-origin media: first try the clone with crossOrigin="anonymous".
   * If the server has no CORS headers that load fails, so retry without
   * crossOrigin. The clone still displays; we never read pixels from it.
   */
  class FrameGrabber {
    constructor(video, onFrame, ui) {
      this.video = video;
      this.onFrame = onFrame;
      this.ui = ui;
      this.mode = 'auto';
      this.src = null;
      this.sourceKey = null;
      this.hlsUrl = null;
      this.dashUrl = null;
      this.thumbsUrl = null;
      this.hls = null;
      this.hlsState = '-';
      this.hlsLevel = '-';
      this.clone = null;
      this.thumbEl = null;
      this.thumbImg = null;
      this.thumbCues = null;
      this.cloneAbort = null;
      this.cloneReady = false;
      this.crossOriginAttempt = null;
      this.seekingKey = null;
      this.pendingKey = null;
      this.wantedKey = null;
      this.seekTimer = 0;
      this.idleTimer = 0;
      this.discoverTimer = 0;
      this.discoveryTries = 0;
      this.failures = 0;
      this.frameGen = 0;
      this._onUrl = () => {
        try {
          this.checkSource();
          if (this.pendingKey !== null && this.mode === 'auto') this.ensureClone();
        } catch (_) { /* ignore */ }
      };
      if (window.__vspHook && window.__vspHook.listeners) {
        window.__vspHook.listeners.push(this._onUrl);
      }
    }

    bucketSize() {
      return clamp(this.video.duration / 200, CONFIG.minBucketSec, CONFIG.maxBucketSec);
    }

    keyFor(time) { return Math.round(time / this.bucketSize()); }

    isMseSrc() { return /^blob:/i.test(this.src || ''); }

    debugInfo() {
      return {
        manifest: urlForHud(this.hlsUrl || this.dashUrl || ''),
        thumbs: this.thumbsUrl ? urlForHud(this.thumbsUrl) : 'no',
        hls: this.hlsState || '-',
        level: this.hlsLevel || '-'
      };
    }

    /** Ask for the frame at `time`. Calls onFrame when the clone is showing it. */
    request(time) {
      this.checkSource();
      if (this.mode !== 'auto') return;
      const key = this.keyFor(time);
      this.wantedKey = key;
      this.touchIdle();
      this.pendingKey = key;
      this.ensureClone();
      this.pump();
    }

    /** Reset everything if the page switched the video to a different source. */
    checkSource() {
      const src = this.video.currentSrc || '';
      const found = discoverForVideo(this.video);
      const key = src + '\n' + (found.hls || '') + '\n' + (found.thumbs || '') + '\n' + (found.dash || '');
      if (key === this.sourceKey) return;
      this.sourceKey = key;
      this.src = src;
      this.hlsUrl = found.hls;
      this.dashUrl = found.dash;
      this.thumbsUrl = found.thumbs;
      const reason = this.unsupportedReason();
      if (reason) { this.toLabelMode(reason); return; }
      // A MediaSource blob may appear before we've seen the manifest; stay in
      // auto and let ensureClone wait / retry discovery.
      this.releaseClone();
      this.mode = 'auto';
      this.failures = 0;
      this.discoveryTries = 0;
      this.crossOriginAttempt = null;
      this.hlsState = this.thumbsUrl ? 'thumbs' : (this.hlsUrl ? 'found' : (this.dashUrl ? 'dash (not loaded)' : (this.isMseSrc() ? 'waiting for manifest' : 'file')));
    }

    unsupportedReason() {
      const v = this.video;
      if (v.srcObject) return 'MediaStream source';
      if (v.mediaKeys) return 'DRM (EME) protected';
      return null;
    }

    toLabelMode(reason) {
      if (this.mode === 'label' && this.hlsState && this.hlsState.indexOf('error') < 0) {
        this.hlsState = this.hlsState;
      }
      if (reason && this.hlsState === '-') this.hlsState = 'label: ' + reason;
      else if (reason && this.hlsState === 'waiting for manifest') this.hlsState = 'label: ' + reason;
      else if (reason && this.hlsState === 'found') this.hlsState = 'error: ' + reason;
      if (this.mode === 'label') return;
      this.mode = 'label';
      log('label-only mode:', reason, this.src, this.hlsUrl);
      this.releaseClone();
    }

    ensureClone() {
      if (this.clone || this.thumbEl || this.mode !== 'auto') return;
      if (this.thumbsUrl) { this.ensureThumbs(); return; }
      if (this.hlsUrl) { this.ensureHls(); return; }
      if (this.isMseSrc() || !this.src) {
        const found = discoverForVideo(this.video);
        this.hlsUrl = found.hls;
        this.thumbsUrl = found.thumbs;
        this.dashUrl = found.dash;
        this.sourceKey = (this.src || '') + '\n' + (this.hlsUrl || '') + '\n' + (this.thumbsUrl || '') + '\n' + (this.dashUrl || '');
        if (this.thumbsUrl) { this.ensureThumbs(); return; }
        if (this.hlsUrl) { this.ensureHls(); return; }
        if (this.dashUrl) {
          this.hlsState = 'dash (not loaded)';
          this.toLabelMode('DASH manifest, no dash.js');
          return;
        }
        this.hlsState = 'waiting for manifest';
        this.discoveryTries += 1;
        if (this.discoveryTries > 12) {
          this.toLabelMode('no HLS manifest found for MediaSource');
          return;
        }
        clearTimeout(this.discoverTimer);
        this.discoverTimer = setTimeout(() => {
          this.discoverTimer = 0;
          if (!this.clone && !this.thumbEl && this.mode === 'auto') this.ensureClone();
        }, 300);
        return;
      }
      this.hlsState = 'file';
      if (this.crossOriginAttempt === null) {
        this.crossOriginAttempt = this.video.crossOrigin || '';
      }
      const clone = this.makeVideoEl();
      if (this.crossOriginAttempt) clone.crossOrigin = this.crossOriginAttempt;
      clone.src = this.src;
      this.clone = clone;
      this.ui.stageClone(clone, this.video);
      log('clone created', this.src, 'crossOrigin =', this.crossOriginAttempt);
    }

    makeVideoEl() {
      const clone = this.video.ownerDocument.createElement('video');
      const abort = new AbortController();
      const opts = { signal: abort.signal };
      this.cloneAbort = abort;
      clone.muted = true;
      clone.defaultMuted = true;
      clone.playsInline = true;
      clone.preload = 'auto';
      clone.controls = false;
      clone.disablePictureInPicture = true;
      clone.setAttribute('playsinline', '');
      clone.setAttribute('muted', '');
      clone.setAttribute('disablepictureinpicture', '');
      clone.setAttribute('data-vsp-clone', '');
      clone.addEventListener('loadedmetadata', () => {
        this.cloneReady = true;
        this.ui.sizeClone(clone, this.video);
        this.pump();
      }, opts);
      clone.addEventListener('seeked', () => this.onSeeked(), opts);
      clone.addEventListener('error', () => this.onCloneError(), opts);
      return clone;
    }

    pageHlsApi() {
      try {
        const w = window.wrappedJSObject;
        return w && w.__vspPageHls ? w.__vspPageHls : null;
      } catch (_) {
        return null;
      }
    }

    callPageHls(method, el, a, b) {
      const w = window.wrappedJSObject;
      const api = this.pageHlsApi();
      if (!w || !api) throw new Error('page hls missing');
      const fn = new w.Function('api', 'method', 'el', 'a', 'b', 'return api[method](el, a, b);');
      const pageEl = el.wrappedJSObject || el;
      return fn(api, method, pageEl, a, b);
    }

    syncHlsInfoFromClone() {
      const clone = this.clone;
      if (!clone) return;
      let state = '', level = '';
      try { state = clone.getAttribute('data-vsp-hls') || ''; } catch (_) { /* ignore */ }
      try { level = clone.getAttribute('data-vsp-hls-level') || ''; } catch (_) { /* ignore */ }
      if (!state) {
        try {
          const info = this.callPageHls('info', clone);
          const raw = info && info.wrappedJSObject ? info.wrappedJSObject : info;
          if (raw) {
            state = raw.state || state;
            level = raw.level || level;
          }
        } catch (_) { /* ignore */ }
      }
      if (level) this.hlsLevel = level;
      if (state) {
        this.hlsState = state;
        if (state.indexOf('error:') === 0 && this.mode === 'auto') {
          this.toLabelMode('hls fatal: ' + state.slice(6));
        }
      }
    }

    ensureHls() {
      const api = this.pageHlsApi();
      let supported = false;
      try { supported = !!(api && api.supported); } catch (_) { /* ignore */ }
      if (!supported) {
        this.toLabelMode('hls.js not available');
        return;
      }
      const clone = this.makeVideoEl();
      this.clone = clone;
      this.hlsState = 'loading';
      this.ui.stageClone(clone, this.video);
      // Flag so releaseClone talks to the page-world instance (there is no
      // isolated-world Hls object to destroy).
      this.hls = { page: true };
      const onHlsEvent = () => {
        this.syncHlsInfoFromClone();
        this.ui.sizeClone(clone, this.video);
      };
      clone.addEventListener('vsp-hls', onHlsEvent, { signal: this.cloneAbort.signal });
      log('hls.js (page) loading', urlForHud(this.hlsUrl));
      try {
        this.callPageHls('start', clone, this.hlsUrl);
        this.syncHlsInfoFromClone();
      } catch (err) {
        this.toLabelMode('hls start failed: ' + String((err && err.message) || err).slice(0, 40));
      }
    }

    ensureThumbs() {
      this.hlsState = 'thumbs loading';
      const doc = this.video.ownerDocument;
      const box = doc.createElement('div');
      const img = doc.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      box.append(img);
      this.thumbEl = box;
      this.thumbImg = img;
      this.thumbCues = [];
      this.ui.stageClone(box, this.video);
      pageFetch(this.thumbsUrl, true).then((text) => {
        if (this.thumbEl !== box) return;
        this.thumbCues = parseVttThumbs(text, this.thumbsUrl);
        this.cloneReady = true;
        this.hlsState = 'thumbs:' + this.thumbCues.length;
        this.pump();
      }).catch((err) => {
        log('thumbs failed', err && err.message);
        this.thumbsUrl = null;
        this.hlsState = 'thumbs error';
        if (this.thumbEl === box) {
          this.thumbEl = null;
          this.thumbImg = null;
          try { box.remove(); } catch (_) { /* ignore */ }
        }
        if (this.mode === 'auto') this.ensureClone();
      });
    }

    onCloneError() {
      if (this.hls) return; // hls.js reports through Events.ERROR
      const tried = this.crossOriginAttempt;
      const wanted = this.wantedKey;
      this.releaseClone();
      if (tried && !this.video.crossOrigin) {
        this.crossOriginAttempt = '';
        this.wantedKey = wanted;
        this.pendingKey = wanted;
        log('clone failed with CORS, retrying without');
        this.ensureClone();
      } else {
        this.toLabelMode('clone could not load the source');
      }
    }

    /** Start the next seek if the clone is idle and something is pending. */
    pump() {
      if (this.mode !== 'auto') return;
      if (this.thumbEl && this.thumbCues) {
        this.pumpThumb();
        return;
      }
      const clone = this.clone;
      if (!clone || !this.cloneReady || this.seekingKey !== null || this.pendingKey === null) return;
      const key = this.pendingKey;
      this.pendingKey = null;
      this.seekingKey = key;
      const t = clamp(key * this.bucketSize(), 0, Math.max(0, (clone.duration || this.video.duration) - 0.05));
      if (clone.readyState >= 2 && Math.abs(clone.currentTime - t) < 0.04 && clone.videoWidth > 0) {
        this.seekingKey = null;
        this.present(key);
        this.pump();
        return;
      }
      if (CONFIG.useFastSeek && clone.fastSeek) clone.fastSeek(t);
      else clone.currentTime = t;
      const timeout = this.hls ? CONFIG.hlsSeekTimeoutMs : CONFIG.seekTimeoutMs;
      this.seekTimer = setTimeout(() => this.onSeekTimeout(), timeout);
    }

    pumpThumb() {
      if (this.seekingKey !== null || this.pendingKey === null || !this.thumbCues.length) return;
      const key = this.pendingKey;
      this.pendingKey = null;
      this.seekingKey = key;
      const t = clamp(key * this.bucketSize(), 0, Math.max(0, this.video.duration - 0.05));
      let cue = null;
      for (let i = 0; i < this.thumbCues.length; i++) {
        const c = this.thumbCues[i];
        if (t >= c.start && t < c.end) { cue = c; break; }
      }
      if (!cue) {
        let best = 0, bestD = Infinity;
        for (let i = 0; i < this.thumbCues.length; i++) {
          const mid = (this.thumbCues[i].start + this.thumbCues[i].end) / 2;
          const d = Math.abs(mid - t);
          if (d < bestD) { bestD = d; best = i; }
        }
        cue = this.thumbCues[best];
      }
      const img = this.thumbImg;
      const apply = () => {
        this.ui.sizeThumb(this.thumbEl, cue.xywh, img);
        this.seekingKey = null;
        this.present(key);
        this.pump();
      };
      if (img.src !== cue.src) {
        img.onload = () => apply();
        img.onerror = () => { this.seekingKey = null; this.pump(); };
        img.src = cue.src;
      } else {
        apply();
      }
    }

    onSeekTimeout() {
      this.seekingKey = null;
      if (++this.failures >= CONFIG.maxSeekFailures) this.toLabelMode('seeks keep timing out');
      else this.pump();
    }

    onSeeked() {
      clearTimeout(this.seekTimer);
      const key = this.seekingKey;
      this.seekingKey = null;
      if (key === null || !this.clone) return;
      this.waitForFrame(this.clone, () => this.present(key));
    }

    /**
     * 'seeked' can fire before the decoder has actually painted a frame,
     * especially on Android with hardware decoding, or when the clone is
     * still buffering a remote file. Wait until the element reports a
     * real intrinsic size (or until a generous timeout) before showing it.
     */
    waitForFrame(video, cb) {
      const gen = ++this.frameGen;
      let settled = false;
      const finish = () => {
        if (settled || gen !== this.frameGen) return;
        settled = true;
        cb();
      };
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => finish());
      }
      const start = performance.now();
      const tick = () => {
        if (settled || gen !== this.frameGen) return;
        if (video.videoWidth > 0 && video.readyState >= 2) { finish(); return; }
        if (performance.now() - start > 8000) { finish(); return; }
        video.ownerDocument.defaultView.requestAnimationFrame(tick);
      };
      tick();
    }

    present(key) {
      if (this.mode !== 'auto') return;
      if (this.thumbEl) {
        this.failures = 0;
        if (key === this.wantedKey || this.pendingKey === null) this.onFrame(this);
        this.pump();
        return;
      }
      const clone = this.clone;
      if (!clone) return;
      if (!clone.videoWidth || !clone.videoHeight || clone.readyState < 2) {
        if (key === this.wantedKey && this.failures < CONFIG.maxSeekFailures) {
          this.failures += 1;
          this.waitForFrame(clone, () => this.present(key));
        } else if (++this.failures >= CONFIG.maxSeekFailures) {
          this.toLabelMode('clone never presented a frame');
        } else {
          this.pump();
        }
        return;
      }
      this.failures = 0;
      if (key === this.wantedKey || this.pendingKey === null) this.onFrame(this);
      this.pump();
    }

    /** The clone holds a decoder and network buffers; drop it when unused. */
    touchIdle() {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.releaseClone(), CONFIG.cloneIdleMs);
    }

    releaseClone() {
      clearTimeout(this.seekTimer);
      clearTimeout(this.idleTimer);
      clearTimeout(this.discoverTimer);
      this.frameGen += 1;
      if (this.hls) {
        if (this.clone && this.hls.page) {
          try { this.callPageHls('destroy', this.clone); } catch (_) { /* ignore */ }
        } else {
          try { this.hls.stopLoad(); } catch (_) { /* ignore */ }
          try { this.hls.destroy(); } catch (_) { /* ignore */ }
        }
        this.hls = null;
      }
      if (this.clone) {
        if (this.cloneAbort) this.cloneAbort.abort();
        this.ui.unstageClone(this.clone);
        try { this.clone.removeAttribute('src'); this.clone.load(); } catch (_) { /* ignore */ }
        this.clone.remove();
      }
      if (this.thumbEl) {
        this.ui.unstageClone(this.thumbEl);
        this.thumbEl.remove();
      }
      this.clone = null;
      this.thumbEl = null;
      this.thumbImg = null;
      this.thumbCues = null;
      this.cloneAbort = null;
      this.cloneReady = false;
      this.seekingKey = null;
      this.pendingKey = null;
    }

    dispose() {
      if (window.__vspHook && window.__vspHook.listeners && this._onUrl) {
        const i = window.__vspHook.listeners.indexOf(this._onUrl);
        if (i >= 0) window.__vspHook.listeners.splice(i, 1);
      }
      this.releaseClone();
    }
  }

  /* ------------------------------------------------------------------ */
  /* PreviewUI: one overlay per document                                 */
  /* ------------------------------------------------------------------ */

  /**
   * <vsp-preview> host with a closed shadow root holding the clone <video>
   * and a time label. Inner styles are set with the CSSOM (element.style),
   * which a page's CSP doesn't block, unlike an inline <style>. Host-level
   * rules are in content.css.
   *
   * The host is made a manual popover when supported. showPopover() puts it
   * in the top layer, above fullscreen players and page z-index stacks. Without
   * popover support we append it inside document.fullscreenElement so it stays
   * visible in fullscreen.
   *
   * The image area stays hidden (time label only) until a clone has actually
   * presented a frame, so the user never sees a black or wrongly-sized box.
   * The clone is kept in an off-screen staging node with a real CSS size so
   * mobile browsers will decode it; display:none would often prevent that.
   */
  class PreviewUI {
    constructor(doc) {
      this.doc = doc;
      this.host = doc.createElement('vsp-preview');
      this.usePopover = typeof this.host.showPopover === 'function';
      if (this.usePopover) this.host.setAttribute('popover', 'manual');
      this.setHostStyle('display', 'none');

      const shadow = this.host.attachShadow({ mode: 'closed' });
      this.box = doc.createElement('div');
      this.box.style.cssText =
        'box-sizing:border-box;padding:3px;border-radius:6px;background:rgba(17,17,17,.88);' +
        'box-shadow:0 2px 10px rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;' +
        'width:max-content;max-width:' + CONFIG.thumbWidth + 'px;';
      this.wrap = doc.createElement('div');
      this.wrap.style.cssText =
        'display:none;overflow:hidden;border-radius:4px;line-height:0;background:transparent;';
      this.label = doc.createElement('div');
      this.label.style.cssText =
        'font:600 12px/16px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff;' +
        'padding:2px 4px 0;font-variant-numeric:tabular-nums;white-space:nowrap;text-align:center;';
      this.debugEl = doc.createElement('div');
      this.debugEl.style.cssText =
        'display:none;font:10px/12px ui-monospace,Menlo,Consolas,monospace;color:#9f9;padding:2px 4px 0;' +
        'white-space:pre-wrap;max-width:' + CONFIG.thumbWidth + 'px;word-break:break-all;';
      this.box.append(this.wrap, this.label, this.debugEl);
      // On-screen but invisible, with a real layout size. An off-document,
      // display:none, or off-screen <video> often never decodes on mobile
      // Firefox, and even desktop Firefox may delay the first frame.
      this.stage = doc.createElement('div');
      this.stage.setAttribute('aria-hidden', 'true');
      this.stage.style.cssText =
        'position:fixed;left:0;top:0;width:' + CONFIG.thumbWidth + 'px;' +
        'height:' + CONFIG.maxThumbHeight + 'px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
      shadow.append(this.box, this.stage);

      this.visible = false;
      this.owner = null;   // TrackedVideo whose clone is in the wrap
      this.anchor = null;  // last {x, zone} passed to show(), for repositioning
      this.mediaReady = false;
    }

    setHostStyle(prop, value) { this.host.style.setProperty(prop, value, 'important'); }

    /** (Re)attach to the right parent and make sure the popover is open. */
    attach() {
      const fs = this.doc.fullscreenElement;
      const parent = !this.usePopover && fs && fs.localName !== 'video' ? fs : this.doc.documentElement;
      if (this.host.parentNode !== parent) parent.append(this.host);
      if (this.usePopover && !this.host.matches(':popover-open')) {
        try { this.host.showPopover(); } catch (_) { /* not connected or blocked; the fixed-position fallback still shows */ }
      }
    }

    sizeClone(clone, source) {
      const { width, height } = thumbCssSize(mediaAspect(clone, source));
      clone.style.cssText =
        'display:block;width:' + width + 'px;height:' + height + 'px;' +
        'max-width:' + CONFIG.thumbWidth + 'px;max-height:' + CONFIG.maxThumbHeight + 'px;' +
        'object-fit:contain;background:transparent;border:0;padding:0;margin:0;';
      this.wrap.style.width = width + 'px';
      this.wrap.style.height = height + 'px';
      this.wrap.style.maxWidth = CONFIG.thumbWidth + 'px';
      this.wrap.style.maxHeight = CONFIG.maxThumbHeight + 'px';
    }

    /** Crop a storyboard sprite (or fit a single thumbnail image) into the wrap. */
    sizeThumb(box, xywh, img) {
      const aspect = (xywh && xywh[3]) ? (xywh[2] / xywh[3]) : mediaAspect(img, null);
      const { width, height } = thumbCssSize(aspect);
      box.style.cssText =
        'display:block;position:relative;overflow:hidden;width:' + width + 'px;height:' + height + 'px;' +
        'max-width:' + CONFIG.thumbWidth + 'px;max-height:' + CONFIG.maxThumbHeight + 'px;background:#000;';
      if (img && xywh && xywh[2] && xywh[3]) {
        const scaleX = width / xywh[2];
        const scaleY = height / xywh[3];
        const natW = img.naturalWidth || (xywh[0] + xywh[2]);
        const natH = img.naturalHeight || (xywh[1] + xywh[3]);
        img.style.cssText =
          'position:absolute;max-width:none;max-height:none;border:0;padding:0;margin:0;' +
          'left:' + Math.round(-xywh[0] * scaleX) + 'px;top:' + Math.round(-xywh[1] * scaleY) + 'px;' +
          'width:' + Math.round(natW * scaleX) + 'px;height:' + Math.round(natH * scaleY) + 'px;';
      } else if (img) {
        img.style.cssText =
          'display:block;width:' + width + 'px;height:' + height + 'px;object-fit:contain;border:0;padding:0;margin:0;';
      }
      this.wrap.style.width = width + 'px';
      this.wrap.style.height = height + 'px';
      this.wrap.style.maxWidth = CONFIG.thumbWidth + 'px';
      this.wrap.style.maxHeight = CONFIG.maxThumbHeight + 'px';
    }

    /** Park the clone off-screen with a real CSS size so it can decode. */
    stageClone(clone, source) {
      this.sizeClone(clone, source);
      if (clone.parentNode !== this.stage && clone.parentNode !== this.wrap) this.stage.append(clone);
    }

    unstageClone(clone) {
      if (this.wrap.contains(clone)) {
        this.wrap.style.display = 'none';
        this.mediaReady = false;
        if (this.owner && this.owner.grabber && this.owner.grabber.clone === clone) this.owner = null;
      }
      if (clone.parentNode) clone.remove();
    }

    /**
     * Get ready to show `tv`. The image area stays hidden (label only) until
     * a frame for this video arrives, so a load that never paints can't leave
     * a black box on screen.
     */
    prepare(tv, labelOnly) {
      if (this.owner !== tv || labelOnly) {
        this.parkCurrent();
        this.owner = tv;
        this.mediaReady = false;
        this.wrap.style.display = 'none';
        this.host.setAttribute('data-vsp-shown', 'label');
      }
      this.updateDebug(tv);
    }

    /** Move the previous clone back to the off-screen stage, if it's still ours. */
    parkCurrent() {
      const held = this.wrap.firstChild;
      if (held) this.stage.append(held);
    }

    /** A frame is on the clone: move it into the visible box and size it. */
    showClone(tv) {
      const g = tv.grabber;
      const clone = g && (g.thumbEl || g.clone);
      if (!clone || g.mode !== 'auto') return;
      if (g.thumbEl) this.sizeThumb(g.thumbEl, null, g.thumbImg);
      else this.sizeClone(clone, tv.video);
      if (clone.parentNode !== this.wrap) {
        this.parkCurrent();
        this.wrap.append(clone);
      }
      this.owner = tv;
      this.mediaReady = true;
      this.host.setAttribute('data-vsp-shown', 'video');
      if (this.wrap.style.display !== 'block') {
        this.wrap.style.display = 'block';
        if (this.visible) this.position();
      }
      this.updateDebug(tv);
    }

    /**
     * Show `text` and place the box centered on pointer x, just above the
     * seekbar zone (below it if there's no room), clamped to this frame's
     * viewport.
     */
    show(x, zone, text) {
      this.label.textContent = text;
      this.attach();
      if (!this.visible) { this.setHostStyle('display', 'block'); this.visible = true; }
      this.anchor = { x, zone };
      this.position();
      this.updateDebug(this.owner);
    }

    position() {
      if (!this.anchor) return;
      const { x, zone } = this.anchor;
      const win = this.doc.defaultView;
      const vw = this.doc.documentElement.clientWidth || win.innerWidth;
      const vh = win.innerHeight;
      const w = this.box.offsetWidth;
      const h = this.box.offsetHeight;
      const gap = 8;
      let top = zone.top - h - gap;
      if (top < 4) top = zone.bottom + gap;
      top = clamp(top, 4, Math.max(4, vh - h - 4));
      const left = clamp(x - w / 2, 4, Math.max(4, vw - w - 4));
      this.setHostStyle('transform', `translate(${Math.round(left)}px, ${Math.round(top)}px)`);
    }

    updateDebug(tv) {
      if (!CONFIG.debug) {
        this.debugEl.style.display = 'none';
        return;
      }
      this.debugEl.style.display = 'block';
      const g = tv && tv.grabber;
      const c = g && g.clone;
      const err = c && c.error ? (c.error.code + ':' + (c.error.message || '')) : 'none';
      const info = g && g.debugInfo ? g.debugInfo() : null;
      const lines = [
        'mode=' + ((g && g.mode) || 'n/a') + (this.mediaReady ? ' shown=video' : ' shown=label'),
        c
          ? 'rs=' + c.readyState + ' ' + c.videoWidth + 'x' + c.videoHeight +
            ' t=' + (c.currentTime || 0).toFixed(2) + ' err=' + err
          : (g && g.thumbEl ? 'thumb' : 'clone=none')
      ];
      if (info) {
        lines.push('man=' + (info.manifest || '-') + ' thumbs=' + (info.thumbs || 'no'));
        lines.push('hls=' + (info.hls || '-') + ' lvl=' + (info.level || '-'));
      }
      this.debugEl.textContent = lines.join('\n');
      if (this.visible) this.position();
    }

    hide() {
      if (!this.visible) return;
      this.visible = false;
      this.setHostStyle('display', 'none');
      this.wrap.style.display = 'none';
      this.mediaReady = false;
      this.host.setAttribute('data-vsp-shown', 'hidden');
      this.parkCurrent();
      if (this.usePopover && this.host.matches(':popover-open')) this.host.hidePopover();
    }

    dispose() {
      this.hide();
      this.host.remove();
    }
  }

  /* ------------------------------------------------------------------ */
  /* TrackedVideo: seekbar zone + grabber for one <video>                */
  /* ------------------------------------------------------------------ */

  class TrackedVideo {
    constructor(video, controller) {
      this.video = video;
      this.seekbar = null;
      this.seekbarCheckedAt = 0;
      this.grabber = new FrameGrabber(video, () => controller.onFrame(this), controller.ui);
    }

    /** Re-run findSeekbar when the cached one is gone, or every 2 s while none is known. */
    currentSeekbar(force) {
      const now = performance.now();
      const stale = this.seekbar ? !this.seekbar.isConnected : now - this.seekbarCheckedAt > 2000;
      if (force || stale) {
        this.seekbar = findSeekbar(this.video);
        this.seekbarCheckedAt = now;
      }
      return this.seekbar;
    }

    /**
     * The on-screen zone that counts as this video's seekbar, or null.
     * {top, bottom, left, right} is the hit area, and railLeft/railWidth is
     * the horizontal span that maps onto 0..duration.
     */
    zone(touch, forceLookup) {
      const v = this.video;
      if (!Number.isFinite(v.duration) || v.duration <= 0) return null; // live stream or no metadata yet
      const vr = v.getBoundingClientRect();
      if (vr.width < CONFIG.minVideoWidth || vr.height < 2) return null;

      // Bottom band over the video. With insets, only the scrubber's span
      // counts, so hovering the play/mute buttons shows nothing.
      const band = (px, insets) => {
        const railLeft = vr.left + insets.left;
        const railWidth = Math.max(1, vr.width - insets.left - insets.right);
        return { top: vr.bottom - px, bottom: vr.bottom, left: railLeft, right: railLeft + railWidth, railLeft, railWidth };
      };

      if (v.controls) return band(CONFIG.nativeBandPx, NATIVE_INSETS);

      const sb = this.currentSeekbar(forceLookup);
      if (sb) {
        const r = sb.getBoundingClientRect();
        if (r.width > 0) {
          const slop = touch ? CONFIG.touchSlopPx : CONFIG.mouseSlopPx;
          return {
            top: r.top - slop, bottom: r.bottom + slop, left: r.left, right: r.right,
            railLeft: r.left, railWidth: r.width
          };
        }
      }
      // Decorative background videos (loop + muted, no controls) never get a band.
      if (CONFIG.fallbackBand && !(v.loop && v.muted)) return band(CONFIG.fallbackBandPx, NO_INSETS);
      return null;
    }

    /**
     * Full-surface swipe-to-seek zone used by Vidstack on coarse pointers.
     * Time is still mapped through the time slider (or the video width if the
     * slider is not in the DOM yet). Null when this isn't that kind of player
     * or metadata is not ready.
     */
    surfaceScrubZone(forceLookup) {
      const v = this.video;
      if (!Number.isFinite(v.duration) || v.duration <= 0) return null;
      const root = closestPlayer(v);
      if (!root || root.hasAttribute('data-no-scrub-gesture')) return null;
      const sb = this.currentSeekbar(forceLookup);
      const vds = isTimeSlider(sb) ||
        !!root.querySelector('.vds-time-slider, [data-media-time-slider], media-time-slider, .vds-video-layout');
      if (!vds) return null;
      const provider = root.querySelector('media-provider, [data-media-provider]');
      const vr = v.getBoundingClientRect();
      const pr = provider ? provider.getBoundingClientRect() : vr;
      if (Math.max(vr.width, pr.width) < CONFIG.minVideoWidth) return null;
      let railLeft, railWidth;
      if (sb) {
        const r = sb.getBoundingClientRect();
        if (r.width > 0) { railLeft = r.left; railWidth = r.width; }
      }
      if (railWidth == null) {
        railLeft = pr.left;
        railWidth = Math.max(1, pr.width);
      }
      return {
        top: Math.min(vr.top, pr.top),
        bottom: Math.max(vr.bottom, pr.bottom),
        left: Math.min(vr.left, pr.left),
        right: Math.max(vr.right, pr.right),
        railLeft,
        railWidth
      };
    }

    dispose() { this.grabber.dispose(); }
  }

  /* ------------------------------------------------------------------ */
  /* DebugHUD: always-on corner overlay when CONFIG.debug is set          */
  /* ------------------------------------------------------------------ */

  class DebugHUD {
    constructor(doc) {
      this.doc = doc;
      this.host = doc.createElement('vsp-debug');
      this.usePopover = typeof this.host.showPopover === 'function';
      if (this.usePopover) this.host.setAttribute('popover', 'manual');
      const shadow = this.host.attachShadow({ mode: 'closed' });
      this.box = doc.createElement('div');
      this.box.style.cssText =
        'box-sizing:border-box;padding:4px 6px;border-radius:4px;' +
        'background:rgba(0,40,0,.82);color:#9f9;font:11px/14px ui-monospace,Menlo,Consolas,monospace;' +
        'white-space:pre-wrap;word-break:break-word;max-width:min(240px,calc(100vw - 16px));' +
        'pointer-events:none;text-shadow:0 1px 0 #000;';
      shadow.append(this.box);
      this.lines = [];
      this.attach();
    }

    attach() {
      const parent = this.doc.documentElement;
      if (this.host.parentNode !== parent) parent.append(this.host);
      if (this.usePopover && !this.host.matches(':popover-open')) {
        try { this.host.showPopover(); } catch (_) { /* fixed-position fallback */ }
      }
    }

    set(text) {
      this.attach();
      if (this.box.textContent !== text) this.box.textContent = text;
    }

    dispose() {
      try { if (this.usePopover && this.host.matches(':popover-open')) this.host.hidePopover(); } catch (_) {}
      this.host.remove();
    }
  }

  /* ------------------------------------------------------------------ */
  /* DocController: discovery + input handling for one document          */
  /* ------------------------------------------------------------------ */

  // Firefox exposes a read-only Element.openOrClosedShadowRoot property to
  // extension content scripts. Unlike el.shadowRoot it also returns *closed*
  // shadow roots. Elsewhere it's undefined and we use the open root.
  const getShadowRoot = (el) => {
    const root = el.openOrClosedShadowRoot;
    return (root === undefined ? el.shadowRoot : root) || null;
  };

  class DocController {
    constructor(doc) {
      this.doc = doc;
      this.win = doc.defaultView;
      this.tracked = new Map();        // video -> TrackedVideo
      this.childFrames = new Map();    // iframe element -> DocController (adopted frames)
      this.frameFirstSeen = new WeakMap();
      this.observedRoots = new WeakSet();
      this.ui = new PreviewUI(doc);
      this.abort = new AbortController();

      this.point = null;               // latest pointer sample {x, y, touch}
      this.pressed = false;            // a button/finger is down
      this.pressOrigin = null;         // {x, y} where the current press began
      this.sawTouchEvents = false;
      this.cancelGrace = 0;            // timer after pointercancel
      this.lastEventObj = null;        // de-dupe window+document listeners
      this.recentEvents = [];          // last event types for the debug HUD
      this.pcancelCount = 0;
      this.lastHitKind = '';
      this.lastReason = 'init';
      this.attrDragging = false;       // preview driven by the player's data-preview
      this.hud = CONFIG.debug ? new DebugHUD(doc) : null;
      this.playerAttrObserver = new MutationObserver(() => this.syncFromPlayer());
      this.observedPlayers = new WeakSet();
      this.active = null;              // TrackedVideo being previewed
      this.dragging = false;           // the press started on the active seekbar
      this.hoverSince = 0;
      this.rafId = 0;
      this.hideTimer = 0;
      this.hoverTimer = 0;
      this.scanTimer = 0;
      this.lastScan = 0;
      this.scanCost = 0;               // ms the last scan took

      doc.documentElement.setAttribute(CLAIM_ATTR, '');
      this.observer = new MutationObserver(() => this.scheduleScan());
      this.observe(doc);
      this.listen();
      this.scan();
      this.updateHud();
    }

    observe(root) {
      if (this.observedRoots.has(root)) return;
      this.observedRoots.add(root);
      this.observer.observe(root, { childList: true, subtree: true });
    }

    listen() {
      const opts = { capture: true, passive: true, signal: this.abort.signal };
      const onPointer = (e) => this.onPointer(e);
      const onTouch = (e) => this.onTouch(e);
      // Window capture runs first, then document. Some pages stopImmediatePropagation
      // on the document; listening on both and de-duping the same event covers that.
      for (const target of [this.win, this.doc]) {
        if (!target || !target.addEventListener) continue;
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
          target.addEventListener(type, onPointer, opts);
        }
        for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
          target.addEventListener(type, onTouch, opts);
        }
      }
      this.doc.addEventListener('pointerout', (e) => {
        if (!e.relatedTarget && e.pointerType === 'mouse' && !this.pressed) this.scheduleHide(CONFIG.mouseHideDelayMs);
      }, opts);
      this.doc.addEventListener('scroll', () => { if (!this.pressed) this.hideNow(); }, opts);
      this.doc.addEventListener('fullscreenchange', () => this.hideNow(), opts);
      this.doc.addEventListener('visibilitychange', () => { if (this.doc.hidden) this.hideNow(); }, opts);
      this.win.addEventListener('load', () => this.scheduleScan(), opts);
    }

    noteEvent(type) {
      this.recentEvents.push(type);
      if (this.recentEvents.length > 10) this.recentEvents.shift();
      if (type === 'pointercancel') this.pcancelCount++;
      this.updateHud();
    }

    /** Same event object arrives at window then document; handle it once. */
    isDuplicate(e) {
      if (this.lastEventObj === e) return true;
      this.lastEventObj = e;
      return false;
    }

    /* ---------- discovery ---------- */

    /**
     * Throttled rescan. The gap grows with what the last scan cost (10x its
     * duration), so a huge, constantly mutating page spends at most ~10% of
     * its main-thread time on scanning, even on slow phones.
     */
    scheduleScan() {
      if (this.scanTimer) return;
      const gap = Math.max(CONFIG.scanThrottleMs, this.scanCost * 10);
      const wait = Math.max(0, gap - (performance.now() - this.lastScan));
      this.scanTimer = setTimeout(() => { this.scanTimer = 0; this.scan(); }, wait);
    }

    /**
     * Deep-walk this document: light DOM, every shadow root (open, plus closed
     * via openOrClosedShadowRoot), and same-origin frames we may adopt. Start tracking new
     * videos and drop the ones that left the DOM.
     */
    scan() {
      const start = performance.now();
      if (this.doc.documentElement) this.doc.documentElement.setAttribute(CLAIM_ATTR, '');
      const found = new Set();
      this.walk(this.doc, found);
      this.lastScan = performance.now();
      this.scanCost = this.lastScan - start;
      for (const v of found) {
        if (!this.tracked.has(v)) {
          this.tracked.set(v, new TrackedVideo(v, this));
          log('tracking video', v.currentSrc || v.src);
        }
        const root = closestPlayer(v);
        if (root) this.observePlayer(root);
      }
      for (const [v, tv] of this.tracked) {
        if (!found.has(v)) this.untrack(v, tv);
      }
      for (const [frame, ctl] of this.childFrames) {
        if (!frame.isConnected || this.frameDoc(frame) !== ctl.doc) {
          ctl.dispose();
          this.childFrames.delete(frame);
        }
      }
      this.updateHud();
    }

    walk(root, found) {
      const walker = this.doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        const name = el.localName;
        if (name === 'vsp-preview' || name === 'vsp-debug') continue;
        if (name === 'video' && !isHelperPreviewVideo(el) && !isOwnPreviewVideo(el)) found.add(el);
        else if (name === 'iframe' || name === 'frame') this.maybeAdoptFrame(el);
        const shadow = getShadowRoot(el);
        if (shadow) {
          this.observe(shadow);
          this.walk(shadow, found);
        }
      }
    }

    frameDoc(frame) {
      try { return frame.contentDocument; } catch (_) { return null; } // cross-origin
    }

    /**
     * Each frame normally runs its own copy of this script (all_frames), which
     * claims its document. A same-origin frame our script never reached (rare,
     * e.g. some script-written frames) gets adopted from here, but only after it
     * has stayed loaded and unclaimed for a while, so the frame's own copy
     * always gets the first chance and nothing is handled twice.
     */
    maybeAdoptFrame(frame) {
      if (this.childFrames.has(frame)) return;
      const doc = this.frameDoc(frame);
      if (!doc || !doc.documentElement || doc.readyState !== 'complete') return;
      if (doc.documentElement.hasAttribute(CLAIM_ATTR)) return;
      const now = performance.now();
      const seen = this.frameFirstSeen.get(frame);
      if (!seen || seen.doc !== doc) {
        this.frameFirstSeen.set(frame, { doc, at: now });
        setTimeout(() => this.scheduleScan(), CONFIG.adoptFrameAfterMs + 50);
        return;
      }
      if (now - seen.at < CONFIG.adoptFrameAfterMs) return;
      log('adopting unclaimed same-origin frame', frame.src);
      const ctl = new DocController(doc);
      this.childFrames.set(frame, ctl);
      doc.defaultView.addEventListener('pagehide', () => {
        ctl.dispose();
        this.childFrames.delete(frame);
      }, { once: true, signal: this.abort.signal });
    }

    observePlayer(root) {
      if (!root || this.observedPlayers.has(root)) return;
      this.observedPlayers.add(root);
      this.playerAttrObserver.observe(root, { attributes: true, attributeFilter: ['data-preview'] });
    }

    /**
     * Vidstack sets data-preview on the player while the user is scrubbing,
     * including the swipe-on-video gesture. If pointer events were cancelled
     * (Android pan) we can still show a preview from that flag and the slider's
     * aria values.
     */
    syncFromPlayer() {
      let found = false;
      for (const tv of this.tracked.values()) {
        if (!tv.video.isConnected) continue;
        const root = closestPlayer(tv.video);
        if (root) this.observePlayer(root);
        if (!root || !root.hasAttribute('data-preview')) continue;
        const v = tv.video;
        if (!Number.isFinite(v.duration) || v.duration <= 0) {
          this.lastReason = 'preview-attr, no-duration';
          this.updateHud();
          continue;
        }
        const zone = tv.zone(true, false) || tv.surfaceScrubZone(false);
        if (!zone) {
          this.lastReason = 'preview-attr, no-zone';
          this.updateHud();
          continue;
        }
        found = true;
        let x = this.point ? this.point.x : (zone.railLeft + zone.railWidth / 2);
        let time = null;
        const sb = tv.currentSeekbar(false);
        if (sb) {
          const now = parseFloat(sb.getAttribute('aria-valuenow'));
          const max = parseFloat(sb.getAttribute('aria-valuemax'));
          const min = parseFloat(sb.getAttribute('aria-valuemin')) || 0;
          if (Number.isFinite(now) && Number.isFinite(max) && max > min) {
            const frac = (now - min) / (max - min);
            time = frac * v.duration;
            x = zone.railLeft + frac * zone.railWidth;
          }
        }
        if (time == null) {
          if (!this.point) continue;
          time = clamp((this.point.x - zone.railLeft) / zone.railWidth, 0, 1) * v.duration;
        }
        this.attrDragging = true;
        this.pressed = true;
        this.dragging = true;
        this.active = tv;
        tv.grabber.checkSource();
        const labelOnly = tv.grabber.mode !== 'auto';
        this.ui.prepare(tv, labelOnly);
        this.ui.show(x, zone, formatTime(time, v.duration));
        if (!labelOnly) tv.grabber.request(time);
        this.lastHitKind = 'attr';
        this.lastReason = 'player data-preview';
        this.updateHud();
        return;
      }
      if (this.attrDragging && !found) {
        this.attrDragging = false;
        this.endPress(true);
      }
    }

    updateHud() {
      if (!this.hud) return;
      const videos = [...this.tracked.keys()].filter((v) => v.isConnected);
      const v = (this.active && this.active.video) || videos[0];
      const dur = v && Number.isFinite(v.duration) ? v.duration.toFixed(1) : (v ? String(v.duration) : '-');
      const src = v ? (v.currentSrc || v.src || '') : '';
      let srcKind = 'none';
      if (v && v.mediaKeys) srcKind = 'drm';
      else if (v && v.srcObject) srcKind = v.srcObject.constructor ? v.srcObject.constructor.name : 'srcObject';
      else if (/^blob:/i.test(src)) srcKind = 'blob/mse';
      else if (src) srcKind = (src.split('?')[0].split('.').pop() || 'url').slice(0, 8);
      const tv0 = this.active || (videos[0] && this.tracked.get(videos[0]));
      const g = tv0 && tv0.grabber;
      const info = g && g.debugInfo ? g.debugInfo() : null;
      if (this.ui && this.ui.visible && this.ui.updateDebug) {
        try { this.ui.updateDebug(tv0); } catch (_) { /* ignore */ }
      }
      const lines = [
        'vsp ' + EXT_VERSION + ' debug',
        'vids=' + videos.length + ' tracked=' + this.tracked.size + ' dur=' + dur + ' ' + srcKind,
        'ev=' + (this.recentEvents.slice(-5).join(',') || '-'),
        'pcancel=' + this.pcancelCount + ' pressed=' + (this.pressed ? 1 : 0) + ' drag=' + (this.dragging ? 1 : 0),
        'hit=' + (this.lastHitKind || '-') + ' ' + (this.lastReason || ''),
        'man=' + ((info && info.manifest) || '-') + ' thumbs=' + ((info && info.thumbs) || 'no'),
        'hls=' + ((info && info.hls) || '-') + ' lvl=' + ((info && info.level) || '-')
      ];
      this.hud.set(lines.join('\n'));
    }

    untrack(v, tv) {
      if (this.active === tv) { this.active = null; this.hideNow(); }
      if (this.ui.owner === tv) this.ui.owner = null;
      tv.dispose();
      this.tracked.delete(v);
      log('untracked video');
    }

    /* ---------- input ---------- */

    onPointer(e) {
      if (this.isDuplicate(e)) return;
      this.noteEvent(e.type);
      const touch = e.pointerType !== 'mouse';
      switch (e.type) {
        case 'pointerdown':
          this.pressed = true;
          this.dragging = false;
          this.attrDragging = false;
          this.pressOrigin = { x: e.clientX, y: e.clientY };
          this.scheduleScan();
          break;
        case 'pointerup':
          this.endPress(touch);
          break;
        case 'pointercancel':
          // On Android, the browser fires this when it takes the pointer for a
          // pan (the video's touch-action is often "manipulation"). Pointer
          // events stop, but touch events usually continue. Do not end the
          // press here; arm a short grace timer in case they don't.
          this.armCancelGrace(touch);
          return;
        default:
          if (performance.now() - this.lastScan > 2000) this.scheduleScan();
      }
      this.sample(e.clientX, e.clientY, touch, e.type === 'pointerdown');
    }

    armCancelGrace(touch) {
      clearTimeout(this.cancelGrace);
      this.cancelGrace = setTimeout(() => {
        this.cancelGrace = 0;
        if (!this.pressed) return;
        if (this.sawTouchEvents) return; // touchend will finish the gesture
        this.lastReason = 'pointercancel grace';
        this.updateHud();
        this.endPress(touch);
      }, 150);
    }

    onTouch(e) {
      if (this.isDuplicate(e)) return;
      this.sawTouchEvents = true;
      clearTimeout(this.cancelGrace);
      this.noteEvent(e.type);
      if (e.type === 'touchend' || e.type === 'touchcancel') {
        if (e.touches.length === 0) this.endPress(true);
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      if (e.type === 'touchstart' && !this.pressed) {
        this.pressed = true;
        this.dragging = false;
        this.attrDragging = false;
        this.pressOrigin = { x: t.clientX, y: t.clientY };
      }
      this.sample(t.clientX, t.clientY, true, e.type === 'touchstart');
    }

    endPress(touch) {
      this.pressed = false;
      this.dragging = false;
      this.pressOrigin = null;
      clearTimeout(this.cancelGrace);
      this.cancelGrace = 0;
      if (touch) this.scheduleHide(CONFIG.touchHideDelayMs);
      else this.schedule();          // mouse: re-check hover state at the release point
    }

    /** Store the latest sample and process it once per animation frame. */
    sample(x, y, touch, isDown) {
      this.point = { x, y, touch, isDown: isDown || (this.point && this.point.isDown) };
      this.schedule();
    }

    schedule() {
      if (!this.rafId) this.rafId = this.win.requestAnimationFrame(() => { this.rafId = 0; this.process(); });
    }

    /** Which tracked video's seekbar zone (if any) contains the point. */
    hitTest(x, y, touch, forceLookup) {
      let surface = null;
      for (const tv of this.tracked.values()) {
        if (!tv.video.isConnected) continue;
        const z = tv.zone(touch, forceLookup);
        if (z && x >= z.left && x <= z.right && y >= z.top && y <= z.bottom) {
          return { tv, zone: z, kind: 'rail' };
        }
        if (touch) {
          const s = tv.surfaceScrubZone(forceLookup);
          if (!surface && s && x >= s.left && x <= s.right && y >= s.top && y <= s.bottom) {
            surface = { tv, zone: s, kind: 'surface' };
          }
        }
      }
      return surface;
    }

    /** Vidstack starts a surface seek after a mostly-horizontal swipe. */
    swipedHorizontally(p) {
      const o = this.pressOrigin;
      if (!o) return false;
      const dx = p.x - o.x;
      const dy = p.y - o.y;
      return Math.abs(dx) >= CONFIG.surfaceScrubPx && Math.abs(dx) >= Math.abs(dy);
    }

    process() {
      const p = this.point;
      if (!p) return;
      const isDown = p.isDown;
      p.isDown = false;

      // Touch has no hover: only preview while a finger is down.
      if (p.touch && !this.pressed) {
        this.lastReason = 'touch but not pressed';
        this.updateHud();
        return;
      }

      let hit = null;
      if (this.dragging && this.active) {
        // Mid-drag the finger may drift off the thin bar vertically; stay on it.
        // Prefer the rail for time mapping and preview placement even when
        // the drag started as a surface swipe (Vidstack maps x against the slider).
        const zone = this.active.zone(p.touch, false) || this.active.surfaceScrubZone(false);
        if (zone) hit = { tv: this.active, zone, kind: 'rail' };
      } else {
        hit = this.hitTest(p.x, p.y, p.touch, isDown);
        // Start a drag on the rail as soon as the finger/button is down.
        // A surface hit only counts after a mostly-horizontal swipe (isDown
        // is only true for the pointerdown sample, so later moves use pressed).
        if (hit && this.pressed) {
          if (hit.kind === 'surface' && !this.swipedHorizontally(p)) {
            this.lastHitKind = 'surface';
            this.lastReason = 'waiting for swipe';
            this.updateHud();
            return;
          }
          this.dragging = true;
        } else if (hit && hit.kind === 'surface' && !this.dragging) {
          this.lastHitKind = 'surface';
          this.lastReason = 'surface, not dragging';
          this.updateHud();
          return;
        }
        // Once a surface swipe is recognized, map and place using the rail.
        if (hit && hit.kind === 'surface' && this.dragging) {
          const rail = hit.tv.zone(p.touch, false);
          if (rail) hit = { tv: hit.tv, zone: rail, kind: 'surface' };
        }
      }

      if (!hit) {
        this.hoverSince = 0;
        this.lastHitKind = '';
        const n = this.tracked.size;
        const anyDur = [...this.tracked.keys()].some((v) => Number.isFinite(v.duration) && v.duration > 0);
        this.lastReason = !n ? 'no video' : (!anyDur ? 'no duration yet' : 'no hit');
        this.updateHud();
        if (this.ui.visible) this.scheduleHide(p.touch ? CONFIG.touchHideDelayMs : CONFIG.mouseHideDelayMs);
        return;
      }

      // Mouse: wait for a short hover first so passing over the bar doesn't flash.
      if (!p.touch && !this.ui.visible && !this.pressed) {
        const now = performance.now();
        if (!this.hoverSince) this.hoverSince = now;
        if (now - this.hoverSince < CONFIG.hoverDelayMs) {
          clearTimeout(this.hoverTimer);
          this.hoverTimer = setTimeout(() => this.schedule(), CONFIG.hoverDelayMs);
          return;
        }
      }

      clearTimeout(this.hideTimer);
      const { tv, zone } = hit;
      const v = tv.video;
      const fraction = clamp((p.x - zone.railLeft) / zone.railWidth, 0, 1);
      const time = fraction * v.duration;

      this.active = tv;
      tv.grabber.checkSource();
      const labelOnly = tv.grabber.mode !== 'auto';
      this.ui.prepare(tv, labelOnly);
      this.ui.show(p.x, zone, formatTime(time, v.duration));
      if (!labelOnly) tv.grabber.request(time);
      this.lastHitKind = hit.kind || 'rail';
      this.lastReason = labelOnly ? 'label-only' : 'showing';
      this.updateHud();
    }

    /** Grabber callback: the clone for `tv` is showing the requested frame. */
    onFrame(tv) {
      if (this.active !== tv || !this.ui.visible || tv.grabber.mode !== 'auto') return;
      this.ui.showClone(tv);
    }

    scheduleHide(delay) {
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => this.hideNow(), delay);
    }

    hideNow() {
      clearTimeout(this.hideTimer);
      clearTimeout(this.hoverTimer);
      this.hoverSince = 0;
      this.ui.hide();
      this.active = null;
    }

    dispose() {
      this.abort.abort();
      this.observer.disconnect();
      this.playerAttrObserver.disconnect();
      clearTimeout(this.scanTimer);
      clearTimeout(this.cancelGrace);
      if (this.rafId) this.win.cancelAnimationFrame(this.rafId);
      this.hideNow();
      if (this.hud) this.hud.dispose();
      for (const [v, tv] of this.tracked) this.untrack(v, tv);
      for (const ctl of this.childFrames.values()) ctl.dispose();
      this.childFrames.clear();
      this.ui.dispose();
      if (this.doc.documentElement) this.doc.documentElement.removeAttribute(CLAIM_ATTR);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Bootstrap                                                           */
  /* ------------------------------------------------------------------ */

  // Skip non-HTML documents (SVG/XML viewers) and documents a parent frame's
  // script already adopted.
  const root = document.documentElement;
  if (!CONFIG.enabled || !(root instanceof HTMLElement) || root.hasAttribute(CLAIM_ATTR)) return;
  const controller = new DocController(document);
  // Release clones and listeners when the page really unloads. Pages kept in
  // the back/forward cache (persisted) stay live and keep working when restored.
  window.addEventListener('pagehide', (e) => { if (!e.persisted) controller.dispose(); });
})();
