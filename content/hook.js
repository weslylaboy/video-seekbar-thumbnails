/*
 * Runs at document_start in every frame. Installs a thin fetch/XHR wrapper
 * *in the page's own window* so HLS/DASH/thumbnail URLs can be recovered
 * later (the <video> often only exposes a MediaSource blob). The wrapper is
 * created with the page's Function constructor so it does not replace fetch
 * with an exportFunction (that breaks page-world Promises / hls.js).
 */
(() => {
  'use strict';

  const hook = (window.__vspHook = window.__vspHook || {
    urls: [],
    thumbs: [],
    listeners: []
  });

  function kindOf(url) {
    if (!url || typeof url !== 'string') return null;
    const u = url.split('#')[0];
    if (/\.m3u8(?:$|\?)/i.test(u) ||
        /application%2Fvnd\.apple\.mpegurl/i.test(u) ||
        /[?&](?:format|type)=m3u8\b/i.test(u)) return 'hls';
    if (/\.mpd(?:$|\?)/i.test(u) || /[?&](?:format|type)=mpd\b/i.test(u)) return 'dash';
    if (/\.vtt(?:$|\?)/i.test(u) && /thumb|sprite|storyboard|preview/i.test(u)) return 'thumbs';
    if (/(?:thumbnails|storyboard|sprite)[^?\s]*\.(?:vtt|json)(?:$|\?)/i.test(u)) return 'thumbs';
    return null;
  }

  function record(url) {
    try { url = String(url || ''); } catch (_) { return; }
    if (!url || url.startsWith('blob:') || url.startsWith('data:')) return;
    const kind = kindOf(url);
    if (!kind) return;
    const list = kind === 'thumbs' ? hook.thumbs : hook.urls;
    if (list.some((x) => x.url === url)) return;
    list.push({ url, kind, at: Date.now() });
    for (let i = 0; i < hook.listeners.length; i++) {
      try { hook.listeners[i](url, kind); } catch (_) { /* ignore */ }
    }
  }

  hook.record = record;
  hook.kindOf = kindOf;

  hook.scanPerformance = function () {
    const sources = [];
    try { sources.push(performance); } catch (_) { /* ignore */ }
    try {
      if (window.wrappedJSObject && window.wrappedJSObject.performance) {
        sources.push(window.wrappedJSObject.performance);
      }
    } catch (_) { /* ignore */ }
    for (let s = 0; s < sources.length; s++) {
      let entries;
      try { entries = sources[s].getEntriesByType('resource'); } catch (_) { continue; }
      if (!entries || !entries.length) continue;
      for (let i = 0; i < entries.length; i++) {
        let name = '';
        try { name = String(entries[i].name || ''); } catch (_) { continue; }
        if (name) record(name);
      }
    }
  };

  window.addEventListener('message', (e) => {
    try {
      if (e.source !== window) return;
      const d = e.data;
      if (d && d.__vspMedia && d.url) record(d.url);
    } catch (_) { /* ignore */ }
  }, true);

  function installPageHook() {
    const w = window.wrappedJSObject;
    if (!w) return false;
    try { if (w.__vspPageHooked) return true; } catch (_) { /* ignore */ }
    const src =
      'if (window.__vspPageHooked) return;' +
      'window.__vspPageHooked = true;' +
      'var rec = function (u) {' +
      '  try { window.postMessage({ __vspMedia: 1, url: String(u || "") }, "*"); } catch (e) {}' +
      '};' +
      'if (typeof fetch === "function") {' +
      '  var orig = fetch;' +
      '  window.fetch = function (input, init) {' +
      '    try {' +
      '      var u = typeof input === "string" ? input : (input && (input.url || input.href));' +
      '      if (u) rec(u);' +
      '    } catch (e) {}' +
      '    return orig.apply(this, arguments);' +
      '  };' +
      '}' +
      'if (window.XMLHttpRequest && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open) {' +
      '  var xo = XMLHttpRequest.prototype.open;' +
      '  XMLHttpRequest.prototype.open = function (method, url) {' +
      '    try { if (url) rec(url); } catch (e) {}' +
      '    return xo.apply(this, arguments);' +
      '  };' +
      '}';
    try {
      const fn = new w.Function(src);
      fn();
      return true;
    } catch (_) {
      return false;
    }
  }

  installPageHook();
  hook.scanPerformance();
  if (!installPageHook()) {
    let n = 0;
    const id = setInterval(() => {
      n += 1;
      if (installPageHook() || n > 80) clearInterval(id);
    }, 50);
  }
})();
