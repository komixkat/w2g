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

## Hosting

Static site; the GitHub Actions workflow publishes to Pages.

## Notes

- MP4 (H.264/AAC) and WebM are safest. MKV/AVI depend on browser codec support.
- Live stream needs a browser that can capture video and decode the file’s audio (AAC/Opus/MP3). AC3/DTS/FLAC MKVs stream video only.
- Streaming and downloads need the host’s tab open.
- Shortcuts: `space`/`k` play-pause, `←`/`→` 5s, `j`/`l` 10s, `f` fullscreen, `m` mute.
- Debug ICE servers: `localStorage.setItem('w2g:ice', JSON.stringify([...]))`.
