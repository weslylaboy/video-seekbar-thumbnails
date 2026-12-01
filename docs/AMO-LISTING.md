# Add-ons.mozilla.org listing helper

Draft copy and a submission checklist for publishing Video Seekbar Preview
on [addons.mozilla.org](https://addons.mozilla.org/) (AMO). Paste these
fields into the developer hub; adjust the support email and add-on URL
slug before you submit.

AMO’s short summary limit is 250 characters. The summary below is also
under 132 characters, which matches the shorter cap used by some other
stores.

## Name

Video Seekbar Preview

Suggested AMO URL slug: `video-seekbar-preview`

## Summary

Shows a thumbnail of the frame under your pointer when you hover or drag a video's seekbar, on desktop and Android.

(115 characters)

## Description

Hover or drag a video’s seekbar, and a small thumbnail shows the frame at that position, with its timestamp. On a phone, the preview also follows a sideways swipe across the video when the player uses that gesture.

**What you get**

- A thumbnail of the frame under your pointer or finger, not just a time label
- Works with ordinary video files and with many streamed (HLS) players
- The visible video is never seeked: a small hidden copy is used for the preview
- Works in Firefox for desktop and Firefox for Android
- Free and open source (MIT). No accounts, no ads, and no remote services

**How to use it**

1. Install the add-on.
2. Open a page with a video and start playback (some players only load the file once you press play).
3. Hover the seekbar with a mouse, or drag the bar — or swipe sideways across the video — with a finger.

The time label is exact. The picture is the nearest short time bucket, which on a very long video can be a few seconds off.

**Limitations**

- DRM-protected videos (for example Netflix or Disney+) cannot be captured. You still get the time label.
- DASH streams (`.mpd`) currently show the time label only.
- Live streams with no end time get no preview.
- A player with unusual markup may not line up perfectly with the bar; a bottom-of-video fallback is used in that case.

Source code: [https://gitlab.com/weslylaboy/video-seekbar-thumbnails](https://gitlab.com/weslylaboy/video-seekbar-thumbnails)

## Categories

Select at most two. One is enough if it is a clean match.

- Firefox: **Photos, Music & Videos**
- Firefox for Android: **Photos, Music & Videos** (check the Android platform box only if you still want Android listed — this add-on is tested on Android)

Optional second category if you want one: **Other**, or **Appearance**. Prefer a single category unless the form feels empty.

Suggested tags: `video`, `seekbar`, `thumbnail`, `preview`, `player`, `android`

## Icon

Upload a square PNG, at least 128×128. Use:

- `icons/icon-512.png` (preferred listing icon), or
- `icons/icon-128.png`

The same artwork is already in the add-on package at 16, 32, 48, 96, and 128 px. There is no toolbar button, so there is no `browser_action` icon.

## License

MIT. The text is in `LICENSE` (Copyright (c) 2026 Wesly). Pick **MIT License** on the listing form.

Third-party: [hls.js](https://github.com/video-dev/hls.js) v1.7.4, Apache License 2.0. See `vendor/hls.js.LICENSE`.

## Privacy policy

This add-on has a privacy policy (check the box and paste the following).

---

Video Seekbar Preview collects no data.

It does not include analytics, advertising, accounts, or crash reporting. It does not send information to the author or to any other server. It does not store browsing history.

The add-on runs only in your browser, on pages that contain a video. If a video is streamed (HLS), a small low-quality copy may be requested from the same site you are already watching, using that site’s ordinary cookies, so a preview frame can be shown. Those requests stay between your browser and the site. Nothing is uploaded elsewhere.

You can uninstall the add-on at any time from Firefox’s add-ons manager.

---

The manifest already declares this with:

```json
"browser_specific_settings": {
  "gecko": {
    "data_collection_permissions": {
      "required": ["none"]
    }
  }
}
```

That key has been required for new AMO submissions since 3 November 2025. Do not remove it.

## Permissions justification

The add-on requests no `permissions` or `optional_permissions` in `manifest.json`. It uses a content script with `matches: ["<all_urls>"]` (plus `all_frames` and `match_about_blank`) so it can attach a preview to a video on any site. Videos are not limited to a fixed list of domains.

Firefox will still tell users that the add-on can access data on all websites, because the content script runs broadly. That access is used only to find `<video>` elements, watch seekbar pointer or touch input, and draw the preview overlay. It does not read form fields, cookies, or page text for any other purpose, and it does not send page content off the device.

## Notes for reviewers

Paste this into **Notes for Reviewers** on the version:

---

Thank you for reviewing Video Seekbar Preview.

This add-on shows a frame thumbnail while the user hovers or drags a video seekbar. It does not collect or transmit personal data (`data_collection_permissions.required` is `none`).

How to test: load any page with a same-origin or CORS-friendly `<video>` (for example a file on archive.org), start playback, and hover or drag the seekbar. A thumbnail and timestamp should appear. On a touch device, a mostly-horizontal swipe on a Vidstack-style player should also open the preview.

Third-party library (unmodified official build except as noted):

- hls.js v1.7.4, light UMD build, Apache-2.0
- Official release tag: https://github.com/video-dev/hls.js/releases/tag/v1.7.4
- Official file: https://github.com/video-dev/hls.js/blob/v1.7.4/dist/hls.light.min.js
- Readable source: https://github.com/video-dev/hls.js/tree/v1.7.4
- License in the package: `vendor/hls.js.LICENSE`
- The copy in `vendor/hls.light.min.js` is that official light build with only the trailing `//# sourceMappingURL=hls.light.min.js.map` comment removed, so the add-on does not request a missing `.map` file. No other edits.

Our own scripts (`content/*.js`, `content/*.css`) are not minified or bundled. The published ZIP/XPI is the source, minus `.git`. A source-code package should not be required for first-party code. If you would like one anyway, the GitLab repo is https://gitlab.com/weslylaboy/video-seekbar-thumbnails (branch `main`).

There is no account, no paid feature, and no remote API.

---

## Manifest notes already in the package

- `browser_specific_settings.gecko.id` is `video-seekbar-preview@example.local`
- `strict_min_version` is `140.0` (desktop) and `142.0` (Android), which matches Firefox’s data-collection consent UI
- `data_collection_permissions.required` is `["none"]`

**Change the add-on ID before the first AMO signing if you do not want `example.local`.** The ID is permanent once AMO has signed the add-on. A typical choice is an email-like string you control, for example `video-seekbar-preview@weslylaboy`. Edit `manifest.json` and ship that build as 0.1.6 (or a new version) so testers who already sideloaded the old ID can reinstall.

## Steps to submit

1. Create or sign in to a [Mozilla account](https://addons.mozilla.org/), then open the [Add-on Developer Hub](https://addons.mozilla.org/developers/) and click **Submit a New Add-on**.
2. Choose a distribution type:
   - **On this site** (listed): public AMO page, search, and automatic updates. Use this to publish it for everyone.
   - **On your own** (unlisted / self-distributed): AMO only signs the file; you host the `.xpi` yourself.
3. Upload `/workspace/video-seekbar-preview.zip` (or the `.xpi`). They are identical.
4. After validation, select compatible platforms: **Firefox for desktop** and **Firefox for Android** (this add-on is tested on both). Do not check Android if you do not want Android users to install it from AMO.
5. When asked whether you need to submit source code: **No** should be enough (see notes above). If the validator flags `vendor/hls.light.min.js` as minified, choose **Yes** and upload a zip of the Git repository, plus the reviewer notes that explain the one-line sourcemap strip.
6. Fill in the name, summary, description, categories, MIT license, privacy policy, and notes for reviewers from this file. Upload `icons/icon-512.png` as the listing icon.
7. Optional but recommended: add 1280×800 screenshots (seekbar hover on desktop, swipe preview on Android). Do not put essential text in the images.
8. Add a support email (required in practice if you want users to reach you). A support site or the GitLab issues page is helpful.
9. Leave “This add-on is experimental” unchecked unless you want reduced visibility. Leave the “requires payment” box unchecked.
10. Submit the version and wait for the confirmation email. Listed add-ons may get a further policy review after they appear.

For official instructions see [Submitting an add-on](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/), [Source code submission](https://extensionworkshop.com/documentation/publish/source-code-submission/), and [Third party library usage](https://extensionworkshop.com/documentation/publish/third-party-library-usage/).
