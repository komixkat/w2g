# vendor

Third-party code that ships with the site, so it never loads from a CDN.

## `mb/` — audio decoding (lazy-loaded)

A tree-shaken build of [Mediabunny](https://mediabunny.dev) (container demuxing) and
[`@mediabunny/ac3`](https://mediabunny.dev/guide/extensions/ac3) (AC-3 / E-AC-3 decoding),
used only when a video's audio track is in a format browsers cannot play (see `js/sidecar.js`).

| file | size (gzip) | loaded |
| --- | --- | --- |
| `entry.js` + `chunk-*.js` | ~74 KB | when a `.mkv`/`.mp4`/`.mov`/`.ts` file is opened, to read its audio tracks |
| `mediabunny-ac3-*.js` | ~305 KB | only when the file has AC-3 / E-AC-3 audio |

Licenses: Mediabunny and `@mediabunny/ac3` are MPL-2.0 (`licenses/`). `@mediabunny/ac3`
embeds a WebAssembly build of FFmpeg's AC-3/E-AC-3 decoders (LGPL-2.1-or-later). Sources:
<https://github.com/Vanilagy/mediabunny> and <https://ffmpeg.org/>; the package README
documents how the WebAssembly module is built. These files are unmodified builds of the
pinned npm versions.

## Rebuild

```
cd vendor
npm install
npm run build
```
