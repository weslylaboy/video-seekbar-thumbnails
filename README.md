# Video Seekbar Preview

This extension shows a small picture of the video when you drag the
progress bar or when you move the mouse over it. It also shows the time.
It works in Firefox on the computer and in Firefox for Android.
The video you are watching does not jump to that point. The picture
comes from a small hidden copy.

I tried it on archive.org, on the computer and on a phone.

![Preview thumbnail above the progress bar on a video](docs/preview-phone.png)

This is how it looks on a phone. The video is Big Buck Bunny by the
Blender Foundation, CC BY 3.0.

## Why I made this

On my phone, many websites do not show a small picture when I drag the
progress bar. I only see the time, so I do not know what is in the video
at that point. I move the bar, wait, move it again, and many times I
lose the place where I was.

Some sites do show a picture, but most of them do not. I wanted
something that works on any site, so I made this extension. It is free,
it does not collect any data, and it works in Firefox for Android.

```
video-seekbar-preview/
├── manifest.json
├── LICENSE
├── README.md
├── .gitignore
├── content/
│   ├── content.js
│   ├── content.css
│   ├── hook.js
│   └── page-hls.js
├── docs/
│   ├── AMO-LISTING.md
│   └── preview-phone.png
├── icons/
│   ├── README.md
│   ├── icon.svg, icon-16.svg, icon-light.svg, icon-light-16.svg
│   ├── icon-16.png, icon-32.png, icon-48.png, icon-96.png
│   ├── icon-128.png, icon-256.png, icon-512.png
│   └── icon-light-16.png, icon-light-32.png, icon-light-48.png,
│       icon-light-96.png, icon-light-128.png, icon-light-256.png,
│       icon-light-512.png
└── vendor/
    ├── README.md
    ├── hls.light.min.js
    └── hls.js.LICENSE
```

content/content.js is the main script. It finds the video and shows the
picture. You can change the settings in the CONFIG object at the top of
that file.

## Install on a computer

This is a temporary install. It goes away when you close Firefox.

1. Open about:debugging and click This Firefox.
2. Click Load Temporary Add-on.
3. Pick manifest.json or the zip file.

## Install on Firefox Nightly for Android

You can do this on the phone, with no computer.

1. Download the xpi file. If you only have the zip, rename it to xpi.
   Do not unzip it.
2. In Nightly, open about:config and set xpinstall.signatures.required
   to false.
3. Open Settings, then About Firefox Nightly, and tap the logo 5 times
   so the debug menu appears.
4. Choose Install add-on from file and pick the xpi.

On normal Firefox you need a signed extension. You have to sign it on
addons.mozilla.org.

## How to use it

Open a page with a video and press play. Drag the progress bar, or move
the mouse over it. The first time, wait a second for the picture to
appear.

On some videos it cannot show the picture. You only see the time. This
happens with protected videos, for example Netflix, and with some
streamed videos.

It needs Firefox 140 on the computer and Firefox 142 on Android. You can
check this in manifest.json.

If you want a green debug box in the corner, set CONFIG.debug to true
in content/content.js. It is off by default.

This project is free and open source under the MIT license.
Copyright (c) 2026 Wesly. See LICENSE.

It uses hls.js to get the picture from some streamed videos.
hls.js is under the Apache License 2.0.
https://github.com/video-dev/hls.js
