# Vendored third-party code

## hls.js

- File: `hls.light.min.js`
- Version: 1.7.4 (light UMD build)
- Upstream: https://github.com/video-dev/hls.js
- License: Apache License 2.0 (see `hls.js.LICENSE`)

The light build omits optional features this extension does not need
(alternate audio, subtitles, EME/DRM, CMCD, interstitials). AES-128
HLS with a key URL is still supported. The source map comment was
removed so the add-on does not request a missing `.map` file.
