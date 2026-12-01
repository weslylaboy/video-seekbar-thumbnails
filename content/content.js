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
 *   FrameGrabber    a hidden clone <video> per video that seeks and paints frames,
 *                   so the visible video is never touched; small LRU cache
 *   PreviewUI       one closed-shadow-DOM overlay per document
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
    debug: false,              // true = log decisions to the console as "[vsp]"

    thumbWidth: 160,           // CSS px; height follows the video's aspect ratio
    maxPixelRatio: 2,          // cap devicePixelRatio for the thumbnail backing store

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
    maxSeekFailures: 3,        // ...after this many, switch that video to label-only
    cloneIdleMs: 30000,        // release the hidden clone after this much inactivity
    useFastSeek: false,        // true = keyframe seeks (faster, less exact frames)

    scanThrottleMs: 700,       // minimum gap between DOM rescans (grows on heavy pages)
    adoptFrameAfterMs: 2000,   // see DocController.maybeAdoptFrame
    minVideoWidth: 120         // ignore tiny videos (ads, avatars)
  };

  const log = (...args) => { if (CONFIG.debug) console.debug('[vsp]', ...args); };

  // Marks a document as handled so a parent frame's script and the frame's
  // own script never both manage it (that would mean two previews).
  const CLAIM_ATTR = 'data-vsp-claimed';

  const NATIVE_INSETS = navigator.appVersion.includes('Android') ? CONFIG.nativeInsets.android : CONFIG.nativeInsets.desktop;
  const NO_INSETS = { left: 0, right: 0 };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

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
  /* FrameGrabber: hidden clone video + thumbnail cache                  */
  /* ------------------------------------------------------------------ */

  /**
   * Produces thumbnails for one video without touching it. Seeking the
   * visible video would interrupt playback and fire seek events the page
   * reacts to, so we load the same URL into a second, off-DOM, muted
   * <video> and seek that one instead.
   *
   * Only the most recently requested time is processed: while a seek is in
   * flight, newer requests overwrite `pendingKey`, and when 'seeked' fires
   * we jump straight to the latest one. Finished frames are kept per time
   * bucket in a small LRU of canvases.
   *
   * Modes:
   *   'auto'  - try to capture frames
   *   'label' - capture impossible here (MediaSource, MediaStream, DRM, the
   *             clone failing to load, seeks timing out, or drawImage throwing);
   *             the UI shows only the time.
   *
   * Cross-origin media: first try the clone with crossOrigin="anonymous".
   * If the server has no CORS headers that load fails, so retry without
   * crossOrigin. The canvas is then "tainted", which only blocks *reading*
   * its pixels. Drawing it on screen still works and we never read pixels,
   * so the preview keeps working instead of dropping to label-only.
   */
  class FrameGrabber {
    constructor(video, onFrame) {
      this.video = video;
      this.onFrame = onFrame;       // (canvas, key) => void
      this.mode = 'auto';
      this.src = null;
      this.cache = new Map();       // key -> canvas, in LRU order (oldest first)
      this.clone = null;
      this.cloneAbort = null;
      this.cloneReady = false;
      this.crossOriginAttempt = null;
      this.seekingKey = null;
      this.pendingKey = null;
      this.wantedKey = null;
      this.seekTimer = 0;
      this.idleTimer = 0;
      this.failures = 0;
    }

    bucketSize() {
      return clamp(this.video.duration / 200, CONFIG.minBucketSec, CONFIG.maxBucketSec);
    }

    keyFor(time) { return Math.round(time / this.bucketSize()); }

    /** Ask for the frame at `time`. Calls onFrame with the cached canvas when one is ready. */
    request(time) {
      this.checkSource();
      if (this.mode !== 'auto') return;
      const key = this.keyFor(time);
      this.wantedKey = key;
      this.touchIdle();
      const hit = this.cache.get(key);
      if (hit) {
        this.cache.delete(key);       // refresh LRU position
        this.cache.set(key, hit);
        this.onFrame(hit, key);
        return;
      }
      this.pendingKey = key;
      this.ensureClone();
      this.pump();
    }

    /** Reset everything if the page switched the video to a different source. */
    checkSource() {
      const src = this.video.currentSrc || '';
      if (src === this.src) return;
      this.releaseClone();
      this.clearCache();
      this.src = src;
      this.mode = 'auto';
      this.failures = 0;
      this.crossOriginAttempt = null;
      const reason = this.unsupportedReason();
      if (reason) this.toLabelMode(reason);
    }

    unsupportedReason() {
      const v = this.video;
      if (v.srcObject) return 'MediaStream source';
      if (v.mediaKeys) return 'DRM (EME) protected';
      if (!this.src) return 'no source URL';
      // blob: URLs are tried too. A plain Blob/File URL loads fine in a
      // clone. A MediaSource URL (HLS/DASH players) can feed only one element,
      // so the clone gets an 'error' and onCloneError switches to label-only.
      // The page's own playback isn't affected.
      return null;
    }

    toLabelMode(reason) {
      if (this.mode === 'label') return;
      this.mode = 'label';
      log('label-only mode:', reason, this.src);
      this.releaseClone();
    }

    ensureClone() {
      if (this.clone || this.mode !== 'auto') return;
      if (this.crossOriginAttempt === null) {
        // Match the page's own CORS mode if it set one; otherwise try CORS first.
        this.crossOriginAttempt = this.video.crossOrigin || 'anonymous';
      }
      const clone = this.video.ownerDocument.createElement('video');
      const abort = new AbortController();
      const opts = { signal: abort.signal };
      clone.muted = true;
      clone.playsInline = true;
      clone.preload = 'metadata';
      if (this.crossOriginAttempt) clone.crossOrigin = this.crossOriginAttempt;
      clone.addEventListener('loadedmetadata', () => {
        this.cloneReady = true;
        this.pump();
      }, opts);
      clone.addEventListener('seeked', () => this.onSeeked(), opts);
      clone.addEventListener('error', () => this.onCloneError(), opts);
      clone.src = this.src;
      this.clone = clone;
      this.cloneAbort = abort;
      log('clone created', this.src, 'crossOrigin =', this.crossOriginAttempt);
    }

    onCloneError() {
      const tried = this.crossOriginAttempt;
      this.releaseClone();
      if (tried && !this.video.crossOrigin) {
        // Probably no CORS headers: retry as a plain (tainting) load.
        this.crossOriginAttempt = '';
        log('clone failed with CORS, retrying without');
        this.ensureClone();
      } else {
        this.toLabelMode('clone could not load the source');
      }
    }

    /** Start the next seek if the clone is idle and something is pending. */
    pump() {
      const clone = this.clone;
      if (!clone || !this.cloneReady || this.seekingKey !== null || this.pendingKey === null) return;
      const key = this.pendingKey;
      this.pendingKey = null;
      if (this.cache.has(key)) { this.pump(); return; }
      this.seekingKey = key;
      const t = clamp(key * this.bucketSize(), 0, Math.max(0, (clone.duration || this.video.duration) - 0.05));
      if (CONFIG.useFastSeek && clone.fastSeek) clone.fastSeek(t);
      else clone.currentTime = t;
      this.seekTimer = setTimeout(() => this.onSeekTimeout(), CONFIG.seekTimeoutMs);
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
      const canvas = this.paintFrame(this.clone);
      if (!canvas) return;
      this.failures = 0;
      this.store(key, canvas);
      // Show it if it's what the user is pointing at, or if nothing better is
      // cached yet (intermediate frames during a fast drag).
      if (key === this.wantedKey || !this.cache.has(this.wantedKey)) this.onFrame(canvas, key);
      this.pump();
    }

    /** Draw the clone's current frame into a new thumbnail canvas. */
    paintFrame(source) {
      const vw = source.videoWidth;
      const vh = source.videoHeight;
      if (!vw || !vh) return null;
      const scale = Math.min(window.devicePixelRatio || 1, CONFIG.maxPixelRatio);
      const canvas = this.video.ownerDocument.createElement('canvas');
      canvas.width = Math.round(CONFIG.thumbWidth * scale);
      canvas.height = Math.max(1, Math.round(canvas.width * vh / vw));
      try {
        canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
      } catch (err) {
        // Capture blocked for this media (e.g. protected content). Stop
        // trying; keep showing the time label.
        this.toLabelMode(`drawImage failed: ${err && err.name}`);
        return null;
      }
      return canvas;
    }

    store(key, canvas) {
      this.cache.set(key, canvas);
      while (this.cache.size > CONFIG.cacheSize) {
        const [oldKey, old] = this.cache.entries().next().value;
        this.cache.delete(oldKey);
        old.width = old.height = 0; // free the backing store promptly
      }
    }

    clearCache() {
      for (const c of this.cache.values()) c.width = c.height = 0;
      this.cache.clear();
    }

    /** The clone holds a decoder and network buffers; drop it when unused. */
    touchIdle() {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.releaseClone(), CONFIG.cloneIdleMs);
    }

    releaseClone() {
      clearTimeout(this.seekTimer);
      clearTimeout(this.idleTimer);
      if (this.clone) {
        this.cloneAbort.abort();
        this.clone.removeAttribute('src');
        this.clone.load();             // actually releases the media resource
      }
      this.clone = null;
      this.cloneAbort = null;
      this.cloneReady = false;
      this.seekingKey = null;
      this.pendingKey = null;
    }

    dispose() {
      this.releaseClone();
      this.clearCache();
    }
  }

  /* ------------------------------------------------------------------ */
  /* PreviewUI: one overlay per document                                 */
  /* ------------------------------------------------------------------ */

  /**
   * <vsp-preview> host with a closed shadow root holding a canvas and a time
   * label. Inner styles are set with the CSSOM (element.style), which a
   * page's CSP doesn't block, unlike an inline <style>. Host-level rules are in
   * content.css.
   *
   * The host is made a manual popover when supported. showPopover() puts it
   * in the top layer, above fullscreen players and page z-index stacks. Without
   * popover support we append it inside document.fullscreenElement so it stays
   * visible in fullscreen.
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
        'box-shadow:0 2px 10px rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;';
      this.canvas = doc.createElement('canvas');
      this.canvas.style.cssText = 'display:none;border-radius:4px;background:#000;';
      this.label = doc.createElement('div');
      this.label.style.cssText =
        'font:600 12px/16px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff;' +
        'padding:2px 4px 0;font-variant-numeric:tabular-nums;white-space:nowrap;text-align:center;';
      this.box.append(this.canvas, this.label);
      shadow.append(this.box);

      this.visible = false;
      this.owner = null;   // TrackedVideo whose frames are currently on the canvas
      this.anchor = null;  // last {x, zone} passed to show(), for repositioning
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

    /**
     * Get ready to show `tv`. The canvas stays hidden (label only) until the
     * first real frame for this video arrives. A video that can't be captured
     * never shows an empty black box, and one that can is shown as soon as a
     * frame is ready.
     */
    prepare(tv, labelOnly) {
      if (this.owner !== tv || labelOnly) {
        this.owner = tv;
        this.canvas.style.display = 'none';
      }
    }

    /** Paint a cached thumbnail; its pixel size already matches the video's aspect ratio. */
    drawFrame(frame) {
      if (this.canvas.width !== frame.width || this.canvas.height !== frame.height) {
        this.canvas.width = frame.width;
        this.canvas.height = frame.height;
      }
      this.canvas.style.width = `${CONFIG.thumbWidth}px`;
      this.canvas.style.height = `${Math.round(CONFIG.thumbWidth * frame.height / frame.width)}px`;
      this.canvas.getContext('2d').drawImage(frame, 0, 0);
      if (this.canvas.style.display !== 'block') {
        this.canvas.style.display = 'block';
        if (this.visible) this.position(); // the box just got taller
      }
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
    }

    position() {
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

    hide() {
      if (!this.visible) return;
      this.visible = false;
      this.setHostStyle('display', 'none');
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
      this.grabber = new FrameGrabber(video, (canvas) => controller.onFrame(this, canvas));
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

    dispose() { this.grabber.dispose(); }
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
      this.sawTouchEvents = false;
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
    }

    observe(root) {
      if (this.observedRoots.has(root)) return;
      this.observedRoots.add(root);
      this.observer.observe(root, { childList: true, subtree: true });
    }

    listen() {
      const opts = { capture: true, passive: true, signal: this.abort.signal };
      const d = this.doc;
      const onPointer = (e) => this.onPointer(e);
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) d.addEventListener(type, onPointer, opts);
      d.addEventListener('pointerout', (e) => {
        if (!e.relatedTarget && e.pointerType === 'mouse' && !this.pressed) this.scheduleHide(CONFIG.mouseHideDelayMs);
      }, opts);
      // After pointercancel (the browser started a pan) pointer events stop on
      // mobile, but touch events keep coming. Many players drive their
      // seekbars from those.
      const onTouch = (e) => this.onTouch(e);
      for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) d.addEventListener(type, onTouch, opts);
      d.addEventListener('scroll', () => { if (!this.pressed) this.hideNow(); }, opts);
      d.addEventListener('fullscreenchange', () => this.hideNow(), opts);
      d.addEventListener('visibilitychange', () => { if (d.hidden) this.hideNow(); }, opts);
      this.win.addEventListener('load', () => this.scheduleScan(), opts);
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
      const found = new Set();
      this.walk(this.doc, found);
      this.lastScan = performance.now();
      this.scanCost = this.lastScan - start;
      for (const v of found) {
        if (!this.tracked.has(v)) {
          this.tracked.set(v, new TrackedVideo(v, this));
          log('tracking video', v.currentSrc || v.src);
        }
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
    }

    walk(root, found) {
      const walker = this.doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        const name = el.localName;
        if (name === 'video') found.add(el);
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

    untrack(v, tv) {
      if (this.active === tv) { this.active = null; this.hideNow(); }
      if (this.ui.owner === tv) this.ui.owner = null;
      tv.dispose();
      this.tracked.delete(v);
      log('untracked video');
    }

    /* ---------- input ---------- */

    onPointer(e) {
      const touch = e.pointerType !== 'mouse';
      switch (e.type) {
        case 'pointerdown':
          this.pressed = true;
          this.dragging = false;
          this.scheduleScan();
          break;
        case 'pointerup':
          this.endPress(touch);
          break;
        case 'pointercancel':
          // On Android, touch events usually continue after a cancel; wait for touchend.
          if (!this.sawTouchEvents) this.endPress(touch);
          return;
        default:
          if (performance.now() - this.lastScan > 2000) this.scheduleScan();
      }
      this.sample(e.clientX, e.clientY, touch, e.type === 'pointerdown');
    }

    onTouch(e) {
      this.sawTouchEvents = true;
      if (e.type === 'touchend' || e.type === 'touchcancel') {
        if (e.touches.length === 0) this.endPress(true);
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      if (e.type === 'touchstart' && !this.pressed) { this.pressed = true; this.dragging = false; }
      this.sample(t.clientX, t.clientY, true, e.type === 'touchstart');
    }

    endPress(touch) {
      this.pressed = false;
      this.dragging = false;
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
      for (const tv of this.tracked.values()) {
        if (!tv.video.isConnected) continue;
        const z = tv.zone(touch, forceLookup);
        if (z && x >= z.left && x <= z.right && y >= z.top && y <= z.bottom) return { tv, zone: z };
      }
      return null;
    }

    process() {
      const p = this.point;
      if (!p) return;
      const isDown = p.isDown;
      p.isDown = false;

      // Touch has no hover: only preview while a finger is down.
      if (p.touch && !this.pressed) return;

      let hit = null;
      if (this.dragging && this.active) {
        // Mid-drag the finger may drift off the thin bar vertically; stay on it.
        const zone = this.active.zone(p.touch, false);
        if (zone) hit = { tv: this.active, zone };
      } else {
        hit = this.hitTest(p.x, p.y, p.touch, isDown);
        if (hit && isDown && this.pressed) this.dragging = true;
      }

      if (!hit) {
        this.hoverSince = 0;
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
    }

    /** Grabber callback: a frame for `tv` is ready. */
    onFrame(tv, canvas) {
      if (this.active !== tv || !this.ui.visible || tv.grabber.mode !== 'auto') return;
      this.ui.drawFrame(canvas);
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
      clearTimeout(this.scanTimer);
      if (this.rafId) this.win.cancelAnimationFrame(this.rafId);
      this.hideNow();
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
