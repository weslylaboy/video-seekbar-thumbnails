# hls.js

File: `hls.light.min.js`
Version: 1.7.4 (light UMD build)
Source: https://github.com/video-dev/hls.js
License: Apache License 2.0. The license text is in `hls.js.LICENSE`.

This is the light build. It leaves out things this extension does not
need, like extra audio tracks and subtitles. Streams that use AES 128
with a key URL still work. The source map comment was removed so the
extension does not request a .map file that is not there.
