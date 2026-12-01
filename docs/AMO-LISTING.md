# Listing text for addons.mozilla.org

Copy these fields into the developer hub on AMO when you publish
Video Seekbar Preview. Change the support email and the public URL
before you submit.

The short summary on AMO can be up to 250 characters. The summary
below is also under 132 characters, which some other stores use.

## Name

Video Seekbar Preview

Suggested URL on AMO: `video-seekbar-preview`

## Summary

Shows a small picture of the video when you drag or hover the progress bar, on a computer and on Android.

(117 characters)

## Description

When you drag or hover the progress bar of a video, a small picture shows the frame at that point, and the time. On a phone, if the player lets you swipe sideways on the video to seek, the picture follows that too.

It works with normal video files and with many streamed videos (HLS). The video you are watching does not jump. A small hidden copy is used for the picture. It works in Firefox on the computer and in Firefox for Android. It is free and open source (MIT). There is no account, no ads, and no remote service.

To use it, install the extension. Open a page with a video and press play, because some players only load the file then. Move the mouse over the progress bar, or drag the bar with a finger. On some players you can also swipe sideways on the video.

The time you see is exact. The picture is the nearest short time step, so on a very long video it can be a few seconds off.

On some videos it cannot show the picture, only the time. This includes protected videos (for example Netflix or Disney+) and DASH streams (.mpd). Live videos with no end time get no preview. If a player has a very unusual layout, the picture may not line up perfectly with the bar.

Source code: https://gitlab.com/weslylaboy/video-seekbar-thumbnails

## Categories

Pick at most two. One is enough if it fits well.

- Firefox: Photos, Music & Videos
- Firefox for Android: Photos, Music & Videos (check the Android box only if you want Android users to find it there; this extension was tested on Android)

A second category is optional: Other, or Appearance. One category is fine.

Suggested tags: `video`, `seekbar`, `thumbnail`, `preview`, `player`, `android`

## Icon

Upload a square PNG, at least 128 x 128. Use `icons/icon-512.png` if you can, or `icons/icon-128.png`.

The same art is already in the package at 16, 32, 48, 96, and 128 pixels. There is no toolbar button, so there is no browser_action icon.

## License

MIT. The text is in LICENSE (Copyright (c) 2026 Wesly). Pick MIT License on the form.

This extension also uses hls.js v1.7.4, Apache License 2.0. See vendor/hls.js.LICENSE.
https://github.com/video-dev/hls.js

## Privacy policy

This extension has a privacy policy. Check the box and paste the text below.

Video Seekbar Preview collects no data.

It has no analytics, ads, accounts, or crash reporting. It does not send information to the author or to any other server. It does not store your browsing history.

The extension runs only in your browser, on pages that have a video. If a video is streamed (HLS), a small low quality copy may be requested from the same site you are already watching, using the normal cookies of that site, so a picture can be shown. Those requests stay between your browser and the site. Nothing is uploaded somewhere else.

You can remove the extension at any time from the Firefox addons manager.

The manifest already says this:

```json
"browser_specific_settings": {
  "gecko": {
    "data_collection_permissions": {
      "required": ["none"]
    }
  }
}
```

AMO has required that key for new submissions since 3 November 2025. Do not remove it.

## Why it runs on all sites

The extension asks for no permissions and no optional permissions in manifest.json. It uses a content script with matches: ["<all_urls>"] (and all_frames and match_about_blank) so it can show a picture on a video on any site. Videos are not limited to a short list of domains.

Firefox will still tell users that the extension can access data on all websites, because the content script runs on many pages. That access is used only to find video elements, watch the progress bar, and draw the picture. It does not read form fields, cookies, or page text for any other reason, and it does not send page content off the device.

## Notes for reviewers

Paste this into Notes for Reviewers on the version:

This extension shows a frame picture while the user drags or hovers a video progress bar. It does not collect or send personal data. data_collection_permissions.required is none.

How to test: open a page with a normal video, for example a file on archive.org, start playback, and drag or hover the progress bar. A picture and the time should appear. On a phone, a mostly sideways swipe on some players should also open the picture.

Copied library (official build, with one small change as noted):

- hls.js v1.7.4, light UMD build, Apache License 2.0
- Official release tag: https://github.com/video-dev/hls.js/releases/tag/v1.7.4
- Official file: https://github.com/video-dev/hls.js/blob/v1.7.4/dist/hls.light.min.js
- Readable source: https://github.com/video-dev/hls.js/tree/v1.7.4
- License in the package: vendor/hls.js.LICENSE
- The copy in vendor/hls.light.min.js is that official light build, with only the last //# sourceMappingURL=hls.light.min.js.map comment removed, so the extension does not request a .map file that is not there. No other edits.

The project scripts (content/*.js, content/*.css) are not minified or bundled. The published ZIP or XPI is the source, minus .git. A separate source package should not be needed for this code. If you still want one, the GitLab repo is https://gitlab.com/weslylaboy/video-seekbar-thumbnails (branch main).

There is no account, no paid feature, and no remote API.

## Manifest notes already in the package

- browser_specific_settings.gecko.id is video-seekbar-preview@example.local
- strict_min_version is 140.0 (computer) and 142.0 (Android), which matches the data collection screen in Firefox
- data_collection_permissions.required is ["none"]

Change the extension id before the first AMO signing if you do not want example.local. The id cannot be changed later once AMO has signed the extension. You can use an id that looks like an email you control, for example video-seekbar-preview@weslylaboy. Edit manifest.json and ship that build as a new version so people who already installed the old id can install it again.

## Steps to submit

1. Create or sign in to a Mozilla account, then open the developer hub on AMO and click the button to submit a new extension.
2. Choose how it is distributed. "On this site" means a public AMO page, search, and automatic updates. Use this to publish it for everyone. "On your own" means AMO only signs the file and you host the .xpi yourself.
3. Upload /workspace/video-seekbar-preview.zip (or the .xpi). They are the same file.
4. After validation, select the platforms: Firefox for desktop and Firefox for Android, if you want both. This extension was tested on both. Do not check Android if you do not want Android users to install it from AMO.
5. When asked whether you need to submit source code, No should be enough (see the notes above). If the validator flags vendor/hls.light.min.js as minified, choose Yes and upload a zip of the Git repository, and use the reviewer notes that explain the source map comment.
6. Fill in the name, summary, description, categories, MIT license, privacy policy, and notes for reviewers from this file. Upload icons/icon-512.png as the listing icon.
7. Screenshots are optional but useful, 1280 x 800, one of the progress bar on a computer and one on Android. Do not put important text only in the images.
8. Add a support email so users can reach you. A support site or the GitLab issues page also helps.
9. Leave "This add-on is experimental" unchecked unless you want it harder to find. Leave the "requires payment" box unchecked.
10. Submit the version and wait for the confirmation email. Listed extensions may get another policy review after they appear.

Official instructions:

- https://extensionworkshop.com/documentation/publish/submitting-an-add-on/
- https://extensionworkshop.com/documentation/publish/source-code-submission/
- https://extensionworkshop.com/documentation/publish/third-party-library-usage/
