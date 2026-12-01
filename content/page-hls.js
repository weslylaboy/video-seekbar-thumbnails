/*
 * MAIN-world helper. Runs just after vendor/hls.light.min.js in the page
 * compartment so MediaSource / object URLs and the preview <video> share
 * the same world (a content-script Hls instance cannot feed a page <video>
 * on Firefox). Stored as window.__VSP_Hls so the page's own Hls, if any,
 * is not clobbered.
 */
(function () {
  'use strict';
  if (window.__vspPageHls) return;
  var H = window.Hls;
  window.__VSP_Hls = H;
  try {
    if (window.Hls === H) delete window.Hls;
  } catch (_) {
    try { window.Hls = undefined; } catch (e2) { /* leave it */ }
  }

  var inst = typeof WeakMap === 'function' ? new WeakMap() : null;
  function rec(el) { return inst ? inst.get(el) : el.__vspHlsRec; }
  function setRec(el, r) { if (inst) inst.set(el, r); else el.__vspHlsRec = r; }

  function emit(el, rec) {
    try {
      el.setAttribute('data-vsp-hls', rec.state || '');
      el.setAttribute('data-vsp-hls-level', rec.level || '');
    } catch (_) { /* ignore */ }
    try { el.dispatchEvent(new Event('vsp-hls')); } catch (e2) { /* ignore */ }
  }

  function pickLowest(hls) {
    var levels = hls.levels || [];
    var min = 0;
    for (var i = 1; i < levels.length; i++) {
      if ((levels[i].bitrate || 1e18) < (levels[min].bitrate || 1e18)) min = i;
    }
    hls.startLevel = min;
    hls.loadLevel = min;
    hls.nextLoadLevel = min;
    hls.autoLevelCapping = min;
    var lv = levels[min];
    return lv
      ? ((lv.width || '?') + 'x' + (lv.height || '?') + '@' + Math.round((lv.bitrate || 0) / 1000) + 'k')
      : ('L' + min);
  }

  window.__vspPageHls = {
    supported: !!(H && typeof H.isSupported === 'function' && H.isSupported()),
    version: (H && H.version) || '',
    start: function (el, url) {
      if (!H || !el || !url) return 'no hls';
      this.destroy(el);
      var r = { state: 'loading', level: '', hls: null };
      setRec(el, r);
      var hls = new H({
        enableWorker: false,
        lowLatencyMode: false,
        testBandwidth: false,
        capLevelToPlayerSize: true,
        startLevel: 0,
        autoStartLoad: true,
        maxBufferLength: 4,
        maxMaxBufferLength: 8,
        maxBufferSize: 2 * 1000 * 1000,
        abrEwmaDefaultEstimate: 100000
      });
      r.hls = hls;
      hls.on(H.Events.MANIFEST_PARSED, function () {
        try { r.level = pickLowest(hls); } catch (_) { /* ignore */ }
        r.state = 'ready';
        emit(el, r);
      });
      hls.on(H.Events.ERROR, function (_ev, data) {
        if (!data) return;
        var msg = String(data.details || data.type || 'error').slice(0, 48);
        if (!data.fatal && /abort/i.test(msg)) return;
        r.state = (data.fatal ? 'error:' : 'warn:') + msg;
        emit(el, r);
        if (!data.fatal) return;
        try {
          if (data.type === H.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === H.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        } catch (e2) {
          r.state = 'error:recover';
          emit(el, r);
        }
      });
      try {
        hls.loadSource(String(url));
        hls.attachMedia(el);
      } catch (err) {
        r.state = 'error:' + String((err && err.message) || err).slice(0, 40);
        emit(el, r);
        return r.state;
      }
      emit(el, r);
      return r.state;
    },
    stop: function (el) {
      var r = rec(el);
      if (r && r.hls) {
        try { r.hls.stopLoad(); } catch (_) { /* ignore */ }
      }
    },
    destroy: function (el) {
      var r = rec(el);
      if (!r) return;
      if (r.hls) {
        try { r.hls.stopLoad(); } catch (_) { /* ignore */ }
        try { r.hls.destroy(); } catch (_) { /* ignore */ }
      }
      if (inst) inst.delete(el);
      else try { delete el.__vspHlsRec; } catch (_) { /* ignore */ }
      try {
        el.removeAttribute('data-vsp-hls');
        el.removeAttribute('data-vsp-hls-level');
      } catch (_) { /* ignore */ }
    },
    info: function (el) {
      var r = rec(el);
      if (!r) return { state: '', level: '' };
      return { state: r.state || '', level: r.level || '' };
    }
  };
})();
