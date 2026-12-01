import { Room } from './room.js';
import { Chat } from './chat.js';
import { LocalPlayer } from './player.js';
import { $, randomId, parseInvite, fmtTime, fmtBytes, clean, clamp, catArt } from './util.js';

const UI = {
  themeToggle: $('themeToggle'), btnHome: $('btnHome'),

  landing: $('viewLanding'), room: $('viewRoom'),
  nameInput: $('nameInput'), joinField: $('joinField'), joinInput: $('joinInput'),
  btnHost: $('btnHost'), btnJoin: $('btnJoin'),

  stage: $('stage'), video: $('video'), fileInput: $('fileInput'),
  stageEmpty: $('stageEmpty'), stageEmptyText: $('stageEmptyText'), btnCopyEmpty: $('btnCopyEmpty'),
  stagePicker: $('stagePicker'), stageBadge: $('stageBadge'), stageTap: $('stageTap'),
  controls: $('controls'), btnPlay: $('btnPlay'), seek: $('seek'),
  statTime: $('statTime'), statDur: $('statDur'),
  volWrap: $('volWrap'), btnMute: $('btnMute'), vol: $('vol'),
  btnFullscreen: $('btnFullscreen'),
  fileName: $('fileName'), syncNote: $('syncNote'), audioNote: $('audioNote'), audioTrack: $('audioTrack'),
  changeFile: $('changeFile'), btnSource: $('btnSource'),

  hostPanel: $('hostPanel'), railState: $('railState'),
  inviteOut: $('inviteOut'), btnCopy: $('btnCopy'), btnShare: $('btnShare'),
  btnWhatsapp: $('btnWhatsapp'), btnTelegram: $('btnTelegram'), btnDiscord: $('btnDiscord'),
  peerList: $('peerList'), chkControl: $('chkControl'),
  manualHost: $('manualHost'), btnMakeCode: $('btnMakeCode'),
  codeWrap: $('codeWrap'), codeOut: $('codeOut'), btnCopyCode: $('btnCopyCode'),
  codeReplyWrap: $('codeReplyWrap'), codeReply: $('codeReply'),
  btnPasteReply: $('btnPasteReply'), btnAcceptReply: $('btnAcceptReply'),

  guestPanel: $('guestPanel'), guestState: $('guestState'), memberList: $('memberList'),
  manualReplyWrap: $('manualReplyWrap'), replyOut: $('replyOut'), btnCopyReply: $('btnCopyReply'),
  connectError: $('connectError'), btnRetry: $('btnRetry'),

  chatList: $('chatList'), chatText: $('chatText'), btnSend: $('btnSend'),
  btnChatToggle: $('btnChatToggle'), chatBubble: $('chatBubble'), chatUnread: $('chatUnread'),
  roomShell: $('roomShell'), toasts: $('toasts'),
};

const state = {
  room: null,
  role: null,
  name: savedName(),
  pendingInvite: null,   // parsed invite from a link
  src: { mode: 'none', verified: null, transfer: null, meta: null },
  streamReady: false,
  scrubbing: false,
  manualPid: '',
  watchLock: null,
  lastPath: null,
  peers: [],
};

const player = new LocalPlayer(UI.video);
player.onAudio = st => renderAudio(st);
player.onBlocked = () => UI.stageTap.classList.remove('hidden');
const chat = new Chat({ list: UI.chatList, input: UI.chatText, send: UI.btnSend });
UI.nameInput.value = state.name;

/* ── helpers ──────────────────────────────────────────────── */

function h(tag, cls, ...kids) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const k of kids) if (k != null) el.append(k);
  return el;
}

function toast(message, kind = '', ttl = 5000) {
  const el = h('div', 'toast' + (kind ? ' ' + kind : ''), message);
  UI.toasts.append(el);
  setTimeout(() => el.remove(), ttl);
}

function showKeys() {
  toast(
    'keys  ·  tap the cat or press ?\n' +
    'space/k play · ←/→ seek · j/l ±10s\n' +
    'f fullscreen · c chat · esc close · m mute',
    'keys', 6500,
  );
}
window.addEventListener('w2g:cat', showKeys);

function setStatus(stateName, text) {
  const label = { idle: 'ready', waiting: 'waiting', connecting: 'connecting', connected: 'connected', error: 'error' }[stateName] || stateName;
  const value = text && stateName === 'connected' ? text : label;
  UI.railState.textContent = value;
  UI.guestState.textContent = value;
}

function savedName() {
  try { return (localStorage.getItem('w2g:name') || '').trim().slice(0, 24); } catch { return ''; }
}
function persistName(name) {
  try { localStorage.setItem('w2g:name', name); } catch { /* storage blocked */ }
}

const THEME_KEY = 'w2g:theme';
const themeMeta = document.querySelector('meta[name="theme-color"]');
const favicon = document.querySelector('link[rel="icon"]');
const ICON_DARK = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%230a0a0d'/%3E%3Ctext x='8' y='12' font-family='sans-serif' font-size='11' font-weight='bold' fill='%232ee66b' text-anchor='middle'%3Ew%3C/text%3E%3C/svg%3E";
const ICON_LIGHT = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%23f6f2f4'/%3E%3Ctext x='8' y='12' font-family='sans-serif' font-size='11' font-weight='bold' fill='%23c2185b' text-anchor='middle'%3Ew%3C/text%3E%3C/svg%3E";

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}
function themeAction() {
  return currentTheme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
}
function updateThemeToggle() {
  const action = themeAction();
  UI.themeToggle.title = action;
  UI.themeToggle.setAttribute('aria-label', action);
}
function applyTheme(theme, { persist = true } = {}) {
  document.documentElement.dataset.theme = theme;
  themeMeta?.setAttribute('content', theme === 'light' ? '#f6f2f4' : '#0a0a0d');
  favicon?.setAttribute('href', theme === 'light' ? ICON_LIGHT : ICON_DARK);
  if (persist) {
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage blocked */ }
  }
  updateThemeToggle();
}

/* Theme switch animation. Dark -> light: light blooms out of the toggle and washes the page.
   Light -> dark: the exact reverse, the light is pulled back into the toggle like a black hole.
   Built on the View Transitions API; browsers without it (or reduced motion) switch instantly. */
const THEME_MS = 950;
let themeBusy = false;

async function switchTheme(next) {
  const root = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!document.startViewTransition || reduce) { applyTheme(next); return; }
  if (themeBusy) return;
  themeBusy = true;

  const wave = document.getElementById('themeWave');
  const light = next === 'light';
  const b = UI.themeToggle.getBoundingClientRect();
  const x = b.left + b.width / 2, y = b.top + b.height / 2;
  const R = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const F = Math.min(170, R * 0.35), end = R + F;          // soft edge width, final radius
  root.style.setProperty('--tx', `${x}px`);
  root.style.setProperty('--ty', `${y}px`);
  root.style.setProperty('--tf', `${F}px`);
  root.classList.add(light ? 'vt-in' : 'vt-out');

  const vt = document.startViewTransition(() => {
    applyTheme(next);
    wave.className = light ? 'glow' : 'hole';
    wave.style.cssText = `left:${x}px;top:${y}px;width:${end * 2}px;height:${end * 2}px`;
  });
  try {
    await vt.ready;
    // One timing for the mask and the ring. The collapse is the exact time-reversal of the bloom.
    const timing = { duration: THEME_MS, easing: 'cubic-bezier(.45,.02,.2,1)', fill: 'both', direction: light ? 'normal' : 'reverse' };
    root.animate({ '--tr': ['0px', `${end}px`] },
      { ...timing, pseudoElement: light ? '::view-transition-new(root)' : '::view-transition-old(root)' });
    const scales = light ? [0, (end - 20) / end] : [45 / end, (end + 45) / end];
    wave.animate({
      transform: scales.map(sc => `translate(-50%,-50%) scale(${sc})`),
      opacity: [0, 1, 1, 0], offset: [0, 0.12, 0.85, 1],
    }, timing);
    await vt.finished;
  } catch { /* transition skipped; the theme is already applied */ }
  root.classList.remove('vt-in', 'vt-out');
  for (const k of ['--tx', '--ty', '--tf']) root.style.removeProperty(k);
  wave.style.cssText = '';
  wave.className = '';
  themeBusy = false;
}

UI.themeToggle.addEventListener('click', () => {
  switchTheme(currentTheme() === 'dark' ? 'light' : 'dark');
});
applyTheme(currentTheme(), { persist: false });

const SESSION_KEY = 'w2g:session';
function saveSession(data) {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(data)); } catch { /* blocked */ }
}
function loadSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    return s && (s.role === 'host' || s.role === 'guest') && /^[a-z0-9]{8,24}$/.test(s.roomId || '') ? s : null;
  } catch { return null; }
}
function clearSession() {
  try { sessionStorage.removeItem(SESSION_KEY); } catch { /* blocked */ }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
      document.body.append(el);
      el.focus();
      el.select();
      const ok = document.execCommand('copy');
      el.remove();
      return ok;
    } catch { return false; }
  }
}

function flashChip(chip, text = 'copied') {
  const label = chip.textContent;
  chip.classList.add('ok');
  chip.textContent = text;
  setTimeout(() => { chip.classList.remove('ok'); chip.textContent = label; }, 1400);
}

/* ── landing ──────────────────────────────────────────────── */

UI.nameInput.addEventListener('input', () => {
  UI.nameInput.classList.remove('invalid');
  UI.nameInput.placeholder = 'name';
  state.name = UI.nameInput.value.trim().slice(0, 24);
});
UI.nameInput.addEventListener('change', () => {
  state.name = clean(UI.nameInput.value, 24);
  persistName(state.name);
});
UI.nameInput.addEventListener('keydown', ev => {
  if (ev.key !== 'Enter') return;
  ev.preventDefault();
  (state.pendingInvite ? UI.btnJoin : UI.btnHost).click();
});

function requireName() {
  const name = clean(UI.nameInput.value, 24);
  if (!name) {
    UI.nameInput.classList.add('invalid');
    UI.nameInput.placeholder = 'enter a name';
    UI.nameInput.focus();
    return false;
  }
  UI.nameInput.classList.remove('invalid');
  state.name = name;
  persistName(name);
  return true;
}

UI.btnHost.addEventListener('click', () => startHost());

UI.btnJoin.addEventListener('click', () => {
  if (state.pendingInvite) { startFromInvite(state.pendingInvite); return; }
  if (UI.joinField.classList.contains('hidden')) {
    UI.joinField.classList.remove('hidden');
    UI.btnJoin.textContent = 'Join';
    UI.joinInput.focus();
    return;
  }
  const parsed = parseInvite(UI.joinInput.value);
  if (!parsed) { toast('Invalid invite link.', 'warn'); UI.joinInput.focus(); return; }
  startFromInvite(parsed);
});

UI.joinInput.addEventListener('keydown', ev => {
  if (ev.key === 'Enter') { ev.preventDefault(); UI.btnJoin.click(); }
});
UI.joinInput.addEventListener('paste', () => {
  setTimeout(() => {
    if (parseInvite(UI.joinInput.value) && clean(UI.nameInput.value, 24)) UI.btnJoin.click();
  }, 0);
});

function startFromInvite(parsed) {
  if (!requireName()) return;
  if (parsed.kind === 'code') startManualGuest(parsed.code);
  else startGuest(parsed.roomId, undefined, parsed.relay);
}

UI.btnHome.addEventListener('click', () => {
  if (state.room && !confirm('Leave the room?')) return;
  leaveRoom();
});

/* ── starting and leaving ─────────────────────────────────── */

function showRoom(role) {
  state.role = role;
  UI.landing.classList.add('hidden');
  UI.room.classList.remove('hidden');
  UI.hostPanel.classList.toggle('hidden', role !== 'host');
  UI.guestPanel.classList.toggle('hidden', role !== 'guest');
  UI.changeFile.classList.toggle('hidden', role !== 'host');
  UI.volWrap.classList.toggle('hidden', role === 'host' && !player.sidecarActive);
  UI.btnRetry.classList.add('hidden');
  UI.connectError.classList.add('hidden');
  UI.manualReplyWrap.classList.add('hidden');
  setChatHidden(false, { schedule: false });
  chat.clear();
  chat.setEnabled(false);
  UI.fileName.textContent = '—';
  UI.syncNote.textContent = '';
  state.src = { mode: 'none', verified: null, transfer: null, meta: null };
  state.streamReady = false;
  window.scrollTo(0, 0);
}

function inviteUrl(roomId) {
  let query = '';
  try {
    const relay = new URLSearchParams(location.search).get('relay');
    if (relay) query = `?relay=${encodeURIComponent(relay)}`;
  } catch { /* no query */ }
  return `${location.origin}${location.pathname}${query}#r.${roomId}`;
}

function startHost(roomId = randomId(12)) {
  if (!requireName()) return;
  leaveRoom({ keepLanding: true });
  const room = new Room({ role: 'host', roomId, name: state.name, player });
  state.room = room;
  showRoom('host');
  attach(room);

  const url = inviteUrl(roomId);
  UI.inviteOut.value = url;
  UI.btnWhatsapp.href = `https://wa.me/?text=${encodeURIComponent(`Watch together with me: ${url}`)}`;
  UI.btnTelegram.href = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent('Watch together with me')}`;
  UI.hostPanel.open = true;
  UI.chkControl.checked = true;
  renderPeers([]);
  renderStage();
  saveSession({ role: 'host', roomId, name: state.name });
  room.openHost();
}

function startGuest(roomId, pid, relay = '') {
  if (!requireName()) return;
  leaveRoom({ keepLanding: true });
  const room = new Room({ role: 'guest', roomId, name: state.name, pid, player, relay });
  state.room = room;
  showRoom('guest');
  attach(room);
  UI.guestState.textContent = 'connecting…';
  renderStage();
  saveSession({ role: 'guest', roomId, pid: room.pid, name: state.name });
  room.openGuest();
}

async function startManualGuest(code) {
  if (!requireName()) return;
  leaveRoom({ keepLanding: true });
  const room = new Room({ role: 'guest', roomId: randomId(12), name: state.name, player });
  state.room = room;
  showRoom('guest');
  attach(room);
  renderStage();
  try {
    UI.replyOut.value = await room.openManual(code);
    UI.manualReplyWrap.classList.remove('hidden');
    UI.guestPanel.open = true;
  } catch (err) {
    toast(err.message || 'that code did not work', 'err');
    leaveRoom();
  }
}

function leaveRoom({ keepLanding = false } = {}) {
  const room = state.room;
  if (room) {
    state.room = null;
    room.leave();
  }
  clearSession();
  exitFullscreen();
  releaseWakeLock();
  player.release();
  UI.video.srcObject = null;
  player.setMuted(false);
  chat.clear();
  chat.setEnabled(false);
  state.src = { mode: 'none', verified: null, transfer: null, meta: null };
  state.streamReady = false;
  state.manualPid = '';
  state.peers = [];
  resetManualHost();
  UI.inviteOut.value = '';
  UI.codeReply.value = '';
  UI.replyOut.value = '';
  UI.stageBadge.classList.add('hidden');
  UI.stageTap.classList.add('hidden');
  UI.fileName.textContent = '—';
  renderClock();

  if (keepLanding) return;
  UI.room.classList.add('hidden');
  UI.landing.classList.remove('hidden');
  UI.btnHost.classList.remove('hidden');
  UI.btnJoin.textContent = 'Join a room';
  UI.joinField.classList.add('hidden');
  UI.joinInput.value = '';
  state.pendingInvite = null;
  state.role = null;
  setStatus('idle');
}

/* ── wiring a room to the page ────────────────────────────── */

function attach(room) {
  const live = fn => (...a) => { if (state.room === room) fn(...a); };

  room.on('status', live(s => {
    setStatus(s.state, s.text);
    const text = s.text || s.state;
    UI.railState.textContent = text;
    UI.guestState.textContent = text;
    chat.setEnabled(s.state === 'connected');
    if (s.state === 'connected') grabWakeLock();
    if (state.role === 'guest') {
      const bad = s.state === 'error';
      UI.connectError.textContent = bad ? s.text : '';
      UI.connectError.classList.toggle('hidden', !bad);
      UI.btnRetry.classList.toggle('hidden', !bad || room.hostClosed);
      if (bad) UI.guestPanel.open = true;
    }
    if (state.role === 'guest' && s.state === 'error' && /ended the room|removed from the room/.test(s.text)) {
      toast(s.text, 'warn');
      leaveRoom();
      return;
    }
    renderStage();
  }));

  room.on('relay', live((s, why) => {
    if (s === 'down') {
      if (state.role === 'host') {
        UI.inviteOut.placeholder = 'invite service unreachable';
        UI.manualHost.open = true;
        toast('Relay down — use codes', 'warn');
      } else {
        toast(`Relay unreachable${why ? ` (${why})` : ''}.`, 'err');
        UI.btnRetry.classList.remove('hidden');
      }
    } else if (s === 'reconnecting') {
      toast('Relay dropped', 'warn');
    }
  }));

  room.on('peers', live(list => { state.peers = list; renderPeers(list); resolveManual(list); }));
  room.on('members', live(renderMembers));
  room.on('notice', live((text, kind) => toast(text, kind)));
  room.on('chat', live(msg => {
    chat.add(msg);
    if (!msg.self && !msg.system) noteIncomingMessage();
  }));
  room.on('meta', live(meta => {
    state.src.meta = meta;
    UI.fileName.textContent = meta?.name || '—';
    renderStage();
  }));
  room.on('source', live(src => {
    if (src.mode !== state.src.mode) state.streamReady = false;
    state.src = src;
    UI.btnSource.classList.toggle('hidden', state.role !== 'guest' || src.mode === 'none');
    renderStage();
  }));
  room.on('stream', live(stream => attachStream(stream)));
  room.on('playstate', live(() => renderClock()));
  room.on('perm', live(() => renderClock()));
  room.on('blocked', live(() => UI.stageTap.classList.remove('hidden')));
  room.on('path', live(info => {
    state.lastPath = info;
    UI.syncNote.textContent = info ? `${info.path}${info.rtt != null ? ` · ${info.rtt} ms` : ''}` : '';
  }));
}

function attachStream(stream) {
  const v = UI.video;
  if (!stream) {
    if (v.srcObject) { v.srcObject = null; }
    v.removeAttribute('data-live');
    state.streamReady = false;
    return;
  }
  if (v.srcObject !== stream) v.srcObject = stream;
  v.dataset.live = '1';
  player.setMuted(UI.btnMute.dataset.muted === 'true');
  v.play().catch(() => UI.stageTap.classList.remove('hidden'));
}

UI.video.addEventListener('playing', () => {
  UI.stageTap.classList.add('hidden');
  if (state.role === 'guest' && state.src.mode === 'stream' && !state.streamReady) {
    state.streamReady = true;
    renderStage();
  }
});

UI.stageTap.addEventListener('click', async () => {
  UI.stageTap.classList.add('hidden');
  player.resumeAudio();
  const room = state.room;
  if (!room) return;
  if (room.isHost) { UI.video.play().catch(() => {}); return; }
  if (state.src.mode === 'local') await room.follower.resume();
  else UI.video.play().catch(() => {});
});

/* ── audio sidecar status ─────────────────────────────────── */

let lastAudioToast = '';

function renderAudio(st) {
  const { status, label, message, tracks, selected } = st;
  let note = '';
  let tip = '';
  if (status === 'loading') note = 'loading audio decoder…';
  else if (status === 'active') { note = `${label} → stereo`; tip = 'w2g decodes this audio here.'; }
  else if (status === 'unsupported') { note = `no audio (${label})`; tip = message; }
  else if (status === 'error') { note = 'audio unavailable'; tip = message; }
  UI.audioNote.textContent = note;
  UI.audioNote.title = tip;
  UI.audioNote.classList.toggle('hidden', !note);

  // A track picker whenever the file offers a choice.
  const choices = tracks || [];
  const show = choices.length > 1 || (choices.length === 1 && status === 'unsupported');
  UI.audioTrack.classList.toggle('hidden', !show);
  if (show) {
    const opts = [];
    if (status !== 'active' || selected == null) opts.push(new Option('Audio: default', ''));
    for (const t of choices) {
      const ch = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[t.channels] || '';
      const text = [t.lang && t.lang !== 'und' ? t.lang : '', t.name, t.label, ch].filter(Boolean).join(' · ');
      opts.push(new Option(text, String(t.index)));
    }
    UI.audioTrack.replaceChildren(...opts);
    UI.audioTrack.value = selected == null ? '' : String(selected);
  }

  // The volume slider is hidden for the host, unless w2g is playing the sound.
  UI.volWrap.classList.toggle('hidden', state.role === 'host' && !player.sidecarActive);

  const key = `${status}:${message}`;
  if ((status === 'unsupported' || status === 'error') && message && key !== lastAudioToast) {
    lastAudioToast = key;
    toast(message, 'warn');
  }
  if (status === 'off' || status === 'probing') lastAudioToast = '';
}

UI.audioTrack.addEventListener('change', () => {
  const v = UI.audioTrack.value;
  player.selectAudioTrack(v === '' ? null : Number(v));
});

/* ── stage: empty state, guest picker, badge ──────────────── */

let pickerKey = '';
let pickerRefs = null;

function setNoMedia(on) { UI.stage.classList.toggle('no-media', on); }

function renderStage() {
  const room = state.room;
  if (!room) { UI.stageEmpty.classList.add('hidden'); UI.stagePicker.classList.add('hidden'); UI.stage.classList.remove('picking'); return; }

  if (room.isHost) {
    const loaded = player.loaded;
    UI.stageEmpty.classList.toggle('hidden', loaded);
    UI.stagePicker.classList.add('hidden');
    UI.stage.classList.remove('picking');
    setNoMedia(!loaded);
    UI.stageEmptyText.textContent = 'Pick a video';
    badge('', '');
    return;
  }

  UI.stageEmpty.classList.add('hidden');
  const src = state.src;
  const media = src.mode === 'local' || (src.mode === 'stream' && state.streamReady);
  UI.stagePicker.classList.toggle('hidden', media);
  UI.stage.classList.toggle('picking', !media);
  setNoMedia(!media);

  if (!media) buildPicker(room);

  if (src.mode === 'local') {
    if (room.status.state !== 'connected') badge('reconnecting…', 'warn');
    else if (src.verified === false) badge('different file, sync may be off', 'warn');
    else if (src.verified === null) badge('waiting for the host’s video', 'warn');
    else badge('in sync with host', 'good');
  } else if (src.mode === 'stream' && state.streamReady) {
    badge(room.status.state === 'connected' ? 'live stream' : 'reconnecting…', room.status.state === 'connected' ? 'good' : 'warn');
  } else {
    badge('', '');
  }
}

let badgeTimer = null;

function badge(text, kind) {
  clearTimeout(badgeTimer);
  UI.stageBadge.textContent = text;
  UI.stageBadge.classList.toggle('hidden', !text);
  UI.stageBadge.classList.remove('good', 'warn', 'idle');
  if (kind) UI.stageBadge.classList.add(kind);
  if (text && kind === 'good') badgeTimer = setTimeout(() => UI.stageBadge.classList.add('idle'), 3000);
}

function wakeBadge() {
  if (UI.stageBadge.classList.contains('hidden') || !UI.stageBadge.classList.contains('good')) return;
  UI.stageBadge.classList.remove('idle');
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => UI.stageBadge.classList.add('idle'), 3000);
}

window.addEventListener('pointermove', wakeBadge, { passive: true });
window.addEventListener('pointerdown', wakeBadge, { passive: true });
window.addEventListener('keydown', wakeBadge);

function pickFile() { UI.fileInput.click(); }

function buildPicker(room) {
  const src = state.src;
  const meta = src.meta;
  const status = room.status;
  const connected = status.state === 'connected';

  let key;
  if (room.hostClosed || status.state === 'error') key = `err:${status.text}`;
  else if (!connected) key = `wait:${status.text}`;
  else if (!meta) key = 'nometa';
  else if (src.mode === 'file') key = 'file';
  else if (src.mode === 'stream') key = 'stream';
  else key = `opts:${meta.fp}:${meta.canStream}`;

  if (key === pickerKey) { updateProgress(src); return; }
  pickerKey = key;
  pickerRefs = null;

  const box = h('div', 'picker');
  const note = text => h('p', 'pick-note', text);

  if (key.startsWith('err:')) {
    box.append(note(status.text || 'something went wrong'));
    const back = h('button', 'btn', 'Back to start');
    back.addEventListener('click', () => leaveRoom());
    box.append(back);
  } else if (key.startsWith('wait:')) {
    box.append(note(status.text || 'connecting…'));
  } else if (key === 'nometa') {
    box.append(note('Waiting for host'));
    const pre = h('button', 'chip', 'Open my copy');
    pre.addEventListener('click', pickFile);
    box.append(pre);
  } else if (key === 'file') {
    box.append(h('div', 'pick-head', h('div', 'pick-title', meta.name), h('div', 'pick-meta', fmtBytes(meta.size))));
    const bar = h('i');
    const sub = h('div', 'pick-sub', 'starting…');
    box.append(h('div', 'progress', bar), sub);
    const cancel = h('button', 'chip', 'Cancel');
    cancel.addEventListener('click', () => state.room?.cancelSource());
    box.append(cancel);
    pickerRefs = { bar, sub, last: { t: 0, got: 0, rate: 0 } };
  } else if (key === 'stream') {
    box.append(note('Stream starting…'));
    const other = h('button', 'chip', 'Other ways');
    other.addEventListener('click', () => state.room?.cancelSource());
    box.append(other);
  } else {
    box.append(h('div', 'pick-head', h('div', 'pick-title', meta.name), h('div', 'pick-meta', `${fmtBytes(meta.size)} · ${fmtTime(meta.dur)}`)));
    const opts = h('div', 'pick-options');

    const own = h('button', 'opt best', h('b', null, 'I have this file'));
    own.type = 'button';
    own.addEventListener('click', pickFile);

    const dl = h('button', 'opt', h('b', null, 'Download it from the host'), h('span', null, fmtBytes(meta.size)));
    dl.type = 'button';
    dl.addEventListener('click', () => state.room?.requestFile());

    const live = h('button', 'opt', h('b', null, 'Watch the live stream'), h('span', null, !meta.canStream
      ? 'unsupported'
      : meta.hasAudio === false ? 'no audio' : null));
    live.type = 'button';
    live.disabled = !meta.canStream;
    live.addEventListener('click', () => state.room?.watchStream());

    opts.append(own, dl, live);
    box.append(opts);
  }
  UI.stagePicker.replaceChildren(box);
  updateProgress(src);
}

function updateProgress(src) {
  if (!pickerRefs || !src.transfer) return;
  const { got, total } = src.transfer;
  const r = pickerRefs;
  r.bar.style.transform = `scaleX(${total ? clamp(got / total, 0, 1).toFixed(4) : 0})`;
  const now = performance.now();
  if (now - r.last.t > 700) {
    if (r.last.t) r.last.rate = (got - r.last.got) / ((now - r.last.t) / 1000);
    r.last.t = now;
    r.last.got = got;
  }
  const pct = total ? Math.floor((got / total) * 100) : 0;
  r.sub.textContent = `${pct}% · ${fmtBytes(got)} of ${fmtBytes(total)}${r.last.rate > 0 ? ` · ${fmtBytes(r.last.rate)}/s` : ''}`;
}

UI.btnSource.addEventListener('click', () => state.room?.cancelSource());

/* ── files: picker, drag and drop ─────────────────────────── */

UI.fileInput.addEventListener('change', ev => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (file) handleFile(file);
});
UI.changeFile.addEventListener('click', pickFile);

async function handleFile(file) {
  const room = state.room;
  if (!room) return;
  try {
    if (room.isHost) {
      await room.setVideo(file);
      renderStage();
      renderClock();
    } else {
      await room.chooseLocalFile(file);
    }
  } catch (err) {
    toast(err.message, 'err');
  }
}

for (const type of ['dragenter', 'dragover']) {
  UI.stage.addEventListener(type, ev => {
    if (!state.room || !ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    UI.stage.classList.add('dragover');
  });
}
for (const type of ['dragleave', 'drop']) {
  UI.stage.addEventListener(type, ev => {
    if (type === 'drop') {
      ev.preventDefault();
      const file = ev.dataTransfer?.files?.[0];
      if (file && state.room) handleFile(file);
    }
    UI.stage.classList.remove('dragover');
  });
}
window.addEventListener('dragover', ev => ev.preventDefault());
window.addEventListener('drop', ev => ev.preventDefault());

/* ── player controls ──────────────────────────────────────── */

function renderClock() {
  const room = state.room;
  const c = room ? room.clock() : { playing: false, time: 0, dur: 0 };
  UI.btnPlay.dataset.playing = String(!!c.playing);
  UI.btnPlay.setAttribute('aria-label', c.playing ? 'Pause' : 'Play');
  const allowed = !room || room.isHost || room.canControl;
  const canSeek = !!room && allowed && c.dur > 0 && !UI.stage.classList.contains('no-media');
  UI.seek.disabled = !canSeek;
  UI.btnPlay.disabled = !allowed;
  UI.btnPlay.title = allowed ? 'Play (space)' : 'The host controls playback';
  if (!state.scrubbing) {
    const frac = c.dur > 0 ? clamp(c.time / c.dur, 0, 1) : 0;
    UI.seek.value = String(Math.round(frac * 1000));
    UI.seek.style.setProperty('--fill', `${frac * 100}%`);
    UI.statTime.textContent = fmtTime(c.time);
  }
  UI.statDur.textContent = fmtTime(c.dur);
}
setInterval(renderClock, 250);
for (const ev of ['play', 'pause', 'seeked', 'loadedmetadata', 'durationchange']) {
  UI.video.addEventListener(ev, renderClock);
}

UI.btnPlay.addEventListener('click', togglePlay);

function togglePlay() {
  const room = state.room;
  if (!room || UI.stage.classList.contains('no-media')) return;
  room.command(room.clock().playing ? 'pause' : 'play');
}

function seekBy(delta) {
  const room = state.room;
  if (!room || UI.stage.classList.contains('no-media')) return;
  const c = room.clock();
  if (!c.dur) return;
  room.command('seek', clamp(c.time + delta, 0, c.dur));
}

UI.seek.addEventListener('pointerdown', () => { state.scrubbing = true; });
UI.seek.addEventListener('input', () => {
  const dur = state.room?.clock().dur || 0;
  const frac = Number(UI.seek.value) / 1000;
  UI.seek.style.setProperty('--fill', `${frac * 100}%`);
  UI.statTime.textContent = fmtTime(frac * dur);
});
UI.seek.addEventListener('change', () => {
  const room = state.room;
  state.scrubbing = false;
  if (!room) return;
  const dur = room.clock().dur;
  room.command('seek', (Number(UI.seek.value) / 1000) * dur);
});
UI.seek.addEventListener('pointerup', () => { state.scrubbing = false; });

UI.vol.addEventListener('input', () => {
  player.setVolume(Number(UI.vol.value) / 100);
  UI.vol.style.setProperty('--fill', `${UI.vol.value}%`);
  if (Number(UI.vol.value) > 0 && UI.btnMute.dataset.muted === 'true') setMuted(false);
});
UI.vol.style.setProperty('--fill', '100%');
UI.btnMute.addEventListener('click', () => setMuted(UI.btnMute.dataset.muted !== 'true'));

function setMuted(on) {
  UI.btnMute.dataset.muted = String(on);
  player.setMuted(on);
}

/* click toggles play, double-click toggles fullscreen */
let clickTimer = null;
UI.video.addEventListener('click', () => {
  clearTimeout(clickTimer);
  clickTimer = setTimeout(togglePlay, 220);
});
UI.video.addEventListener('dblclick', () => { clearTimeout(clickTimer); toggleFullscreen(); });

document.addEventListener('keydown', ev => {
  if (!state.room || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const t = ev.target;
  if (ev.key === 'Escape' && (t === UI.chatText || !isChatHidden())) {
    ev.preventDefault();
    closeChat();
    return;
  }
  if (t && (t.tagName === 'INPUT' && t.type === 'text' || t.tagName === 'TEXTAREA')) return;
  if (t && t.tagName === 'BUTTON' && ev.key === ' ') return;
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  switch (key) {
    case ' ': case 'k': ev.preventDefault(); togglePlay(); break;
    case 'ArrowLeft': ev.preventDefault(); seekBy(-5); break;
    case 'ArrowRight': ev.preventDefault(); seekBy(5); break;
    case 'j': seekBy(-10); break;
    case 'l': seekBy(10); break;
    case 'f': toggleFullscreen(); break;
    case 'c': ev.preventDefault(); focusChat(); break;
    case '?': ev.preventDefault(); showKeys(); break;
    case 'm': if (state.role === 'guest') setMuted(UI.btnMute.dataset.muted !== 'true'); break;
  }
});

/* hide the controls while playing and the pointer is still */
let idleTimer = null;
function wakeControls() {
  UI.stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (UI.btnPlay.dataset.playing === 'true' && !state.scrubbing) UI.stage.classList.add('idle');
  }, 3000);
}
for (const ev of ['pointermove', 'pointerdown', 'keydown']) UI.stage.addEventListener(ev, wakeControls);
UI.video.addEventListener('pause', wakeControls);

/* ── fullscreen + fading overlay chat ─────────────────────── */

const CHAT_IDLE_MS = 4500;
let chatTimer = null;

const isFullscreen = () => document.fullscreenElement === UI.roomShell;

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) { await document.exitFullscreen(); return; }
    if (!UI.roomShell.requestFullscreen) { toast('fullscreen unavailable', 'warn'); return; }
    await UI.roomShell.requestFullscreen({ navigationUI: 'hide' });
  } catch { toast('fullscreen failed', 'err'); }
}
function exitFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

const isChatHidden = () => UI.roomShell.classList.contains('chat-hidden');

function setChatHidden(hidden, { schedule = true } = {}) {
  UI.roomShell.classList.toggle('chat-hidden', hidden);
  UI.btnChatToggle.setAttribute('aria-label', hidden ? 'Show chat' : 'Hide chat');
  UI.btnChatToggle.title = hidden ? 'Show chat' : 'Hide chat';
  if (hidden) {
    clearChatTimer();
    if (document.activeElement === UI.chatText) UI.chatText.blur();
    return;
  }
  clearUnread();
  if (schedule) scheduleChatHide();
}
function focusChat() {
  setChatHidden(false);
  if (document.activeElement !== UI.chatText) UI.chatText.focus();
}
function closeChat() {
  setChatHidden(true);
}
function scheduleChatHide() {
  clearChatTimer();
  if (!isFullscreen() || isChatHidden()) return;
  chatTimer = setTimeout(() => { if (isFullscreen() && !isChatHidden()) setChatHidden(true); }, CHAT_IDLE_MS);
}
function clearChatTimer() { if (chatTimer) clearTimeout(chatTimer); chatTimer = null; }
function clearUnread() {
  UI.chatUnread.hidden = true;
  UI.chatBubble.classList.remove('has-unread');
}
function noteIncomingMessage() {
  if (!isFullscreen()) return;
  if (!isChatHidden()) { scheduleChatHide(); return; }
  UI.chatUnread.hidden = false;
  UI.chatBubble.classList.remove('has-unread');
  void UI.chatBubble.offsetWidth;
  UI.chatBubble.classList.add('has-unread');
}

UI.btnFullscreen.addEventListener('click', toggleFullscreen);
UI.chatBubble.addEventListener('click', () => { setChatHidden(false); if (isFullscreen()) UI.chatText.focus(); });
UI.btnChatToggle.addEventListener('click', () => setChatHidden(!isChatHidden()));
UI.chatText.addEventListener('focus', () => {
  setChatHidden(false, { schedule: false });
  scheduleChatHide();
  if (window.innerWidth <= 860) setTimeout(() => UI.chatText.scrollIntoView({ block: 'nearest' }), 120);
});
UI.chatText.addEventListener('input', scheduleChatHide);
UI.chatText.addEventListener('keydown', scheduleChatHide);
UI.chatText.addEventListener('blur', () => { if (isFullscreen()) scheduleChatHide(); });
UI.roomShell.addEventListener('pointermove', () => { if (isFullscreen() && !isChatHidden()) scheduleChatHide(); });
UI.roomShell.addEventListener('pointerdown', () => { if (isFullscreen() && !isChatHidden()) scheduleChatHide(); });

document.addEventListener('fullscreenchange', () => {
  const fs = isFullscreen();
  UI.btnFullscreen.setAttribute('aria-pressed', String(fs));
  UI.btnFullscreen.title = fs ? 'Exit fullscreen (f)' : 'Fullscreen (f)';
  UI.btnFullscreen.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Fullscreen');
  setChatHidden(false, { schedule: false });
  if (fs) scheduleChatHide(); else clearChatTimer();
});

/* ── chat ─────────────────────────────────────────────────── */

function sendChat() {
  const text = UI.chatText.value.trim();
  if (!text || !state.room) return;
  if (!state.room.chat(text)) return;
  UI.chatText.value = '';
  UI.chatText.focus();
  scheduleChatHide();
}
UI.btnSend.addEventListener('click', sendChat);
UI.chatText.addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); sendChat(); }
});

/* ── invite: copy, share ──────────────────────────────────── */

UI.inviteOut.addEventListener('focus', () => UI.inviteOut.select());
UI.inviteOut.addEventListener('click', () => UI.inviteOut.select());

UI.btnCopy.addEventListener('click', async () => {
  const url = UI.inviteOut.value.trim();
  if (!url) return;
  if (await copyText(url)) flashChip(UI.btnCopy); else toast('copy failed', 'err');
});

UI.btnCopyEmpty.addEventListener('click', async () => {
  const url = UI.inviteOut.value.trim();
  if (!url) return;
  if (await copyText(url)) flashChip(UI.btnCopyEmpty, 'copied!'); else toast('copy failed', 'err');
});

if (navigator.share) UI.btnShare.classList.remove('hidden');
UI.btnShare.addEventListener('click', async () => {
  const url = UI.inviteOut.value.trim();
  if (!url) return;
  try {
    await navigator.share({ title: 'w2g, watch together', text: 'Watch together with me', url });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    if (await copyText(url)) toast('invite copied');
  }
});

UI.btnDiscord.addEventListener('click', async () => {
  const url = UI.inviteOut.value.trim();
  if (!url) return;
  if (await copyText(url)) flashChip(UI.btnDiscord, 'copied!');
});

/* ── people ───────────────────────────────────────────────── */

function modeTag(p, haveVideo) {
  if (p.status !== 'connected') return ['connecting…', 'warn'];
  if (p.transfer) {
    const pct = p.transfer.total ? Math.floor((p.transfer.done / p.transfer.total) * 100) : 0;
    return [`downloading ${pct}%`, 'warn'];
  }
  if (p.mode === 'local') return ['own copy', 'good'];
  if (p.mode === 'file') return ['downloaded', 'good'];
  if (p.mode === 'stream') return ['live stream', 'good'];
  return haveVideo ? ['choosing how to watch…', ''] : ['', ''];
}

function renderPeers(list) {
  if (!list.length) {
    UI.peerList.replaceChildren(h('p', 'hint', 'Nobody yet'));
    return;
  }
  const haveVideo = !!state.room?.meta;
  const rows = list.map(p => {
    const row = h('div', 'person');
    row.dataset.status = p.status;
    const tags = h('span', 'person-tags');
    const [label, kind] = modeTag(p, haveVideo);
    if (label) tags.append(h('span', `tag ${kind}`, label));
    if (p.status === 'connected' && p.path) {
      tags.append(h('span', `tag ${p.path === 'direct' ? '' : 'warn'}`, `${p.path}${p.rtt != null ? ` · ${p.rtt} ms` : ''}`));
    }
    const kick = h('button', 'x', '✕');
    kick.type = 'button';
    kick.title = `Remove ${p.name}`;
    kick.setAttribute('aria-label', `Remove ${p.name}`);
    kick.addEventListener('click', () => state.room?.kick(p.pid));
    const name = h('span', 'person-name', p.name);
    if (Number.isInteger(p.color)) name.style.color = `var(--irc-${p.color})`;
    const cat = h('span', 'person-cat', catArt(p.cat));
    cat.setAttribute('aria-hidden', 'true');
    row.append(cat, h('span', 'sr-only', p.status || 'unknown'), name, tags, kick);
    return row;
  });
  UI.peerList.replaceChildren(...rows);
}

function renderMembers(list) {
  if (!list?.length) return;
  const rows = list.map(m => {
    const row = h('div', 'person');
    row.dataset.status = 'connected';
    const tags = h('span', 'person-tags');
    if (m.host) tags.append(h('span', 'tag good', 'host'));
    if (!m.host && m.name === state.name) tags.append(h('span', 'tag', 'you'));
    const name = h('span', 'person-name', m.name);
    if (Number.isInteger(m.color)) name.style.color = `var(--irc-${m.color})`;
    const cat = h('span', 'person-cat', catArt(m.cat));
    cat.setAttribute('aria-hidden', 'true');
    row.append(cat, h('span', 'sr-only', 'connected'), name, tags);
    return row;
  });
  UI.memberList.replaceChildren(...rows);
}

/* ── manual codes (host) ──────────────────────────────────── */

function resetManualHost() {
  UI.codeWrap.classList.add('hidden');
  UI.codeReplyWrap.classList.add('hidden');
  UI.codeOut.value = '';
  state.manualPid = '';
}

function resolveManual(list) {
  if (!state.manualPid) return;
  const p = list.find(x => x.pid === state.manualPid);
  if (!p || p.status === 'connected') resetManualHost();
}

UI.btnMakeCode.addEventListener('click', async () => {
  const room = state.room;
  if (!room?.isHost) return;
  UI.btnMakeCode.disabled = true;
  UI.btnMakeCode.textContent = 'Building…';
  try {
    const { pid, code } = await room.manualOffer();
    state.manualPid = pid;
    UI.codeOut.value = code;
    UI.codeWrap.classList.remove('hidden');
    UI.codeReplyWrap.classList.remove('hidden');
  } catch (err) {
    toast(err.message || 'could not build a code', 'err');
  } finally {
    UI.btnMakeCode.disabled = false;
    UI.btnMakeCode.textContent = 'Make an invite code';
  }
});

UI.btnCopyCode.addEventListener('click', async () => {
  if (await copyText(UI.codeOut.value)) flashChip(UI.btnCopyCode);
});
UI.btnCopyReply.addEventListener('click', async () => {
  if (await copyText(UI.replyOut.value)) flashChip(UI.btnCopyReply);
});
UI.btnPasteReply.addEventListener('click', async () => {
  try {
    UI.codeReply.value = (await navigator.clipboard.readText()).trim();
    if (UI.codeReply.value.length > 20) UI.btnAcceptReply.click();
  } catch { toast('paste failed', 'err'); }
});
for (const field of [UI.codeOut, UI.replyOut]) {
  field.addEventListener('focus', () => field.select());
  field.addEventListener('click', () => field.select());
}
UI.btnAcceptReply.addEventListener('click', async () => {
  const room = state.room;
  if (!room?.isHost) return;
  const code = UI.codeReply.value.trim();
  if (!code) { toast('paste the reply code', 'warn'); return; }
  UI.btnAcceptReply.disabled = true;
  try {
    await room.manualAccept(state.manualPid, code);
    UI.codeReply.value = '';
  } catch (err) {
    toast(err.message || 'that code did not work', 'err');
  } finally {
    UI.btnAcceptReply.disabled = false;
  }
});

UI.chkControl.addEventListener('change', () => state.room?.setGuestControl(UI.chkControl.checked));

/* ── guest: retry ─────────────────────────────────────────── */

UI.btnRetry.addEventListener('click', () => {
  const room = state.room;
  if (!room || room.isHost) return;
  startGuest(room.roomId, room.pid, room.relayBase);
});

/* ── keep the screen awake ────────────────────────────────── */

async function grabWakeLock() {
  if (!('wakeLock' in navigator) || state.watchLock) return;
  try {
    state.watchLock = await navigator.wakeLock.request('screen');
    state.watchLock.addEventListener('release', () => { state.watchLock = null; });
  } catch { /* not allowed; keep the tab focused */ }
}
function releaseWakeLock() {
  try { state.watchLock?.release(); } catch { /* already released */ }
  state.watchLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (state.room?.status.state === 'connected' && document.visibilityState === 'visible') grabWakeLock();
});

/* ── startup: invite links and session restore ────────────── */

function inviteFromHash() {
  const raw = location.hash;
  if (!raw) return null;
  const parsed = parseInvite(raw.startsWith('#i.') || raw.startsWith('#r.') ? location.href : '');
  if (parsed) history.replaceState(null, '', location.pathname + location.search);
  return parsed;
}

function useInvite(parsed) {
  clearSession();
  state.pendingInvite = parsed;
  UI.btnHost.classList.add('hidden');
  UI.btnJoin.textContent = 'Join session';
  if (state.name) startFromInvite(parsed);
}

const invited = inviteFromHash();
if (invited) {
  useInvite(invited);
} else {
  const s = loadSession();
  const name = s?.name || state.name;
  if (s && name) {
    UI.nameInput.value = name;
    state.name = name;
    if (s.role === 'host') {
      startHost(s.roomId);
      toast('Room restored. Pick a video.', 'warn');
    } else {
      startGuest(s.roomId, s.pid);
      toast('Rejoining the room…', 'warn');
    }
  } else if (s) {
    clearSession();
  }
}

window.addEventListener('hashchange', () => {
  const parsed = inviteFromHash();
  if (parsed && !state.room) useInvite(parsed);
});

/* debug handle, handy from the console */
window.__w2g = { state, player, chat, get room() { return state.room; } };
