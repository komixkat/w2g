# w2g

Watch a video together with friends. One invite link, no sign-up, no server to run.
The video plays on your computer and goes straight to your friends' browsers.

## How it works

1. **Start a room**, pick a video, and send the invite link (copy, WhatsApp, Telegram, share sheet).
2. Friends open the link. Each one chooses how to watch:
   - **I have this file**: open their own copy. Playback is synced, with perfect quality and no bandwidth. The file is verified by a quick fingerprint.
   - **Download it from the host**: the file is sent peer-to-peer, then plays locally and in sync.
   - **Watch the live stream**: nothing to download, but quality depends on the host's upload (not available if the host's browser cannot capture video, e.g. Safari).
3. Anyone can play, pause or seek (the host can turn this off). Chat is built in.

Up to 6 guests per room. The link keeps working if someone drops or the host refreshes the page.

## Hosting

It is a static site. Deploy it as is (the included GitHub Actions workflow publishes to GitHub Pages). There is nothing to run on a server.

## What is the "relay"?

Two browsers must swap a few small connection messages before they can talk directly.
w2g does that through the free public [ntfy.sh](https://ntfy.sh) service. Messages are
deflated and AES-GCM encrypted with a key derived from the room id (never sent), and the
topic name is a hash of the room id, so the service cannot read them. Video, chat and
sync never go through it.

If the relay is blocked or down, the host panel has **manual codes**: copy/paste a code each
way, no third party at all. To use your own relay, set `RELAY_URL` in `js/config.js`
(any ntfy-compatible server).

## Connecting across strict networks (TURN)

Most pairs connect directly. Some networks (carrier-grade NAT, strict firewalls) cannot, and
need a TURN relay. Free TURN requires an account, so none is bundled. Add yours in
`js/config.js`, either as `TURN_SERVERS` or via `TURN_CREDENTIALS_URL` (Metered's free tier works).
The people list shows `direct` or `relayed` for each guest.

## Files

| file | purpose |
| --- | --- |
| `js/config.js` | relay, STUN/TURN, limits |
| `js/relay.js` | encrypted signaling over ntfy |
| `js/rtc.js` | WebRTC link: perfect negotiation, trickle ICE, stereo Opus |
| `js/room.js` | room protocol: host hub, guests, sources, sync, kick |
| `js/player.js` | local playback, file fingerprint, drift-corrected follower |
| `js/transfer.js` | peer-to-peer file transfer with backpressure |
| `js/signaling.js` | manual copy/paste codes |
| `js/main.js` | UI |

## Shortcuts

`space`/`k` play-pause, `←` `→` seek 5s, `j` `l` seek 10s, `f` fullscreen, `m` mute.

## Notes

- Use MP4 (H.264/AAC) or WebM. MKV/AVI often do not play in browsers.
- Streaming and downloads need the host's tab open. Large downloads use browser memory/disk on the guest's side.
- Debug: `localStorage.setItem('w2g:ice', JSON.stringify([...]))` overrides the ICE servers.
