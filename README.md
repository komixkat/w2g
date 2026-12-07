# w2g

Watch a video together. One link, no sign-up, no uploads.

## Use

1. Start a room, pick a video, share the invite link (Copy, WhatsApp, Telegram, Discord).
2. Guests choose: open their own copy, download peer-to-peer, or watch the live stream.
3. Playback and chat are shared. Host can disable guest controls.

Up to 6 guests. Rooms survive refreshes.

## Signaling

Browsers swap small encrypted messages through [ntfy.sh](https://ntfy.sh) before talking directly. Messages use a hashed topic and AES-GCM; media and files never touch the relay. Manual codes in the host panel work without it. Self-host or change relays with `RELAY_URL` / `?relay=` in `js/config.js`.

Strict networks may need TURN: set `TURN_SERVERS` or `TURN_CREDENTIALS_URL` in `js/config.js`. The people list shows `direct` or `relayed`.

## Audio browsers can't play (AC-3, E-AC-3)

Many MKVs carry Dolby Digital audio, which browsers cannot decode. When a file has such a track,
w2g plays the sound itself: the video element keeps showing the picture (muted), while a Web Worker
demuxes and decodes the audio and an AudioWorklet plays it. The video is the master clock; audio is
steered to match it (about 3–25 ms in testing, including the sound card's output latency), and it
follows seeks, pauses and speed changes. 5.1 is downmixed to stereo.

- Works everywhere the file is played: the host, live-stream guests (the sound goes into the stream), guests with their own copy, and downloaded copies.
- Only downloaded when needed: ~74 KB (gzip) to read a `.mkv`/`.mp4`/`.mov`/`.ts` file's tracks, plus ~305 KB for the AC-3 decoder when a track needs it. Nothing is loaded from a CDN (`vendor/`).
- Files are read in small windows with `File.slice`, so a 6 GB movie is never held in memory; decoding stays ~6 s ahead of playback.
- Files with several audio tracks get a track picker under the video; switching is live, and a streaming guest hears it within a second or two.
- Not supported: DTS, TrueHD (the video plays, and you get a message saying why). Subtitles are not shown.
- Video the browser cannot decode (for example 10-bit HEVC without hardware support) is a separate matter and is not handled. If it will not play, remux or transcode it once, e.g. `ffmpeg -i in.mkv -c:v libx264 -c:a aac out.mp4`.

Decoder licenses and rebuild steps: `vendor/README.md`.

## Stream quality

Live-stream mode seeds the browser's bandwidth estimate (`STREAM_START_BITRATE` in `js/config.js`), so the picture reaches full quality in seconds instead of ramping up slowly from a very low start. `STREAM_MAX_BITRATE` is only a ceiling. Add `?startbitrate=0` to the host's URL to compare without it. File downloads already run at the browser's data-channel limit (about 23 MB/s measured on one machine), well above typical upload speeds.

## Hosting

Static site; the GitHub Actions workflow publishes to Pages.

## Notes

- MP4 (H.264/AAC) and WebM are safest. MKV/AVI depend on browser codec support.
- In Firefox, a large Matroska file is played through a tiny local Service Worker that serves it as a range stream, so seeking keeps working deep into the film. Responses are capped to a few megabytes so a seek cannot pull the whole file into memory. The file never leaves the device.
- Live stream needs a browser that can capture video (Chrome, Edge, Firefox; not Safari). Dolby Digital audio is handled by w2g itself, see below.
- Streaming and downloads need the host’s tab open.
- Shortcuts: `space`/`k` play-pause, `←`/`→` 5s, `j`/`l` 10s, `f` fullscreen, `m` mute.
- Debug ICE servers: `localStorage.setItem('w2g:ice', JSON.stringify([...]))`.
