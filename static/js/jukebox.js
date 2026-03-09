/**
 * jukebox.js — AMI Rowe Laserstar-style CD jukebox frontend
 *
 * Each panel has two layers:
 *   back grid  — static, always visible underneath
 *   flipper    — the element that animates (contains the front grid)
 *
 * Forward navigation (right arrow):
 *   LR and RL flippers exit (showing current content flipping away).
 *   Their back grids are pre-filled with the next page's LR/RL content,
 *   so that content is already visible behind the flip.
 *   LL and RR flippers enter as the "other side" of the flip.
 *   Their back grids still hold the current page's LL/RR content,
 *   which stays visible behind the entering flipper.
 *
 * Backward navigation (left arrow) is the exact spatial inverse.
 */

'use strict';

/* ── Constants ───────────────────────────────────────────────────────────── */

const ALBUMS_PER_PAGE = 12;
const ANIM_MS         = 350;
const INPUT_LEN       = 4;

/* ── Sound engine ────────────────────────────────────────────────────────── */

const SOUNDS = {};
['digit', 'arrow', 'cooldown', 'accept'].forEach(name => {
  const a = new Audio(`/static/sounds/${name}.mp3`);
  a.preload = 'auto';
  SOUNDS[name] = a;
});

function playSound(name) {
  const snd = SOUNDS[name];
  if (!snd) return;
  snd.currentTime = 0;
  snd.play().catch(() => {});
}

/* ── State ───────────────────────────────────────────────────────────────── */

let albums      = [];
let currentPage = 0;
let totalPages  = 0;
let inputBuf    = '';
let isAnimating = false;

// Cooldown state
let cooldownEndsAt = null;   // Date.now() ms when cooldown expires (null = no cooldown)
let cooldownTimer  = null;   // setTimeout handle

/* ── Initialisation ──────────────────────────────────────────────────────── */

async function init() {
  try {
    const res = await fetch('/api/albums');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    albums     = await res.json();
    totalPages = Math.max(1, Math.ceil(albums.length / ALBUMS_PER_PAGE));
    renderPanels();
    syncBackGrids();
    updatePageDisplay();
  } catch (err) {
    ledSet('ERR ', 'error');
    console.error('Failed to load albums:', err);
    return;
  }

  // Restore any in-progress cooldown from the server (handles page refresh mid-cooldown)
  try {
    const sr = await fetch('/api/status');
    if (sr.ok) {
      const sd = await sr.json();
      if (sd.cooldown_seconds > 0) startCooldown(sd.cooldown_seconds);
    }
  } catch { /* non-fatal */ }

  document.querySelectorAll('.kbtn[data-digit]').forEach(btn => {
    btn.addEventListener('click', () => pressDigit(btn.dataset.digit));
  });
  document.getElementById('btn-prev').addEventListener('click', () => navigate(-1));
  document.getElementById('btn-next').addEventListener('click', () => navigate(+1));

  // Fix buttons getting stuck in pressed state on touch devices
  document.querySelectorAll('.kbtn').forEach(btn => {
    btn.addEventListener('pointerdown',   () => btn.classList.add('pressed'));
    btn.addEventListener('pointerup',     () => btn.classList.remove('pressed'));
    btn.addEventListener('pointercancel', () => btn.classList.remove('pressed'));
    btn.addEventListener('pointerleave',  () => btn.classList.remove('pressed'));
  });
}

/* ── Panel rendering ─────────────────────────────────────────────────────── */

function renderPanels() {
  const base = currentPage * ALBUMS_PER_PAGE;
  const page = albums.slice(base, base + ALBUMS_PER_PAGE);

  fillGrid('grid-ll', page.slice(0, 3));
  fillGrid('grid-lr', page.slice(3, 6));
  fillGrid('grid-rl', page.slice(6, 9));
  fillGrid('grid-rr', page.slice(9, 12));
}

function syncBackGrids() {
  const base = currentPage * ALBUMS_PER_PAGE;
  const page = albums.slice(base, base + ALBUMS_PER_PAGE);

  fillGrid('grid-ll-back', page.slice(0, 3));
  fillGrid('grid-lr-back', page.slice(3, 6));
  fillGrid('grid-rl-back', page.slice(6, 9));
  fillGrid('grid-rr-back', page.slice(9, 12));
}

function fillGrid(id, subset) {
  const grid = document.getElementById(id);
  if (!grid) return;
  grid.innerHTML = '';
  for (let i = 0; i < 3; i++) {
    grid.appendChild(buildTile(subset[i] ?? null));
  }
}

function buildTile(album) {
  const tile = document.createElement('div');

  if (!album) {
    tile.className = 'album-tile tile-empty';
    return tile;
  }

  tile.className = 'album-tile';

  const info = document.createElement('div');
  info.className = 'tile-info';

  const numEl = document.createElement('div');
  numEl.className = 'album-num';
  numEl.textContent = String(album.number).padStart(2, '0');
  info.appendChild(numEl);

  const headerEl = document.createElement('div');
  headerEl.className = 'album-header';

  const artistEl = document.createElement('div');
  artistEl.className = 'album-artist';
  artistEl.textContent = album.artist || '';

  const nameEl = document.createElement('div');
  nameEl.className = 'album-name';
  nameEl.textContent = album.name || '';

  headerEl.appendChild(artistEl);
  headerEl.appendChild(nameEl);
  info.appendChild(headerEl);

  const songsEl = document.createElement('div');
  songsEl.className = 'tile-songs';
  album.songs.forEach(s => {
    const row = document.createElement('div');
    row.className = 'song-row';

    const n = document.createElement('span');
    n.className   = 'song-num';
    n.textContent = String(s.number).padStart(2, '0');

    const t = document.createElement('span');
    t.className   = 'song-title';
    t.textContent = s.title;

    row.appendChild(n);
    row.appendChild(t);
    songsEl.appendChild(row);
  });
  info.appendChild(songsEl);

  const art = document.createElement('div');
  art.className = 'tile-art';

  if (album.has_art) {
    const img = document.createElement('img');
    img.src     = `/album-art/${album.number}`;
    img.alt     = album.name;
    img.loading = 'lazy';
    art.appendChild(img);
  } else {
    const ph = document.createElement('div');
    ph.className   = 'tile-art-placeholder';
    ph.textContent = (album.name || '?')[0].toUpperCase();
    art.appendChild(ph);
  }

  tile.appendChild(info);
  tile.appendChild(art);
  return tile;
}

/* ── Navigation & flip animation ─────────────────────────────────────────── */

function navigate(dir) {
  if (isAnimating) return;

  const target = currentPage + dir;
  if (target < 0 || target >= totalPages) return;

  playSound('arrow');

  isAnimating = true;

  const flipLL = document.getElementById('flipper-ll');
  const flipLR = document.getElementById('flipper-lr');
  const flipRL = document.getElementById('flipper-rl');
  const flipRR = document.getElementById('flipper-rr');

  // Compute next page content for pre-filling back grids.
  const nextBase = target * ALBUMS_PER_PAGE;
  const nextPage = albums.slice(nextBase, nextBase + ALBUMS_PER_PAGE);

  if (dir > 0) {
    /*
     * Phase 1 — LR and RL flippers exit toward the viewer.
     * Pre-fill their back grids with the next page's content so it is
     * already visible behind the flipper as it sweeps away.
     */
    fillGrid('grid-lr-back', nextPage.slice(3, 6));
    fillGrid('grid-rl-back', nextPage.slice(6, 9));
    flipLR.classList.add('anim-lr-exit-fwd');
    flipRL.classList.add('anim-rl-exit-fwd');
  } else {
    fillGrid('grid-ll-back', nextPage.slice(0, 3));
    fillGrid('grid-rr-back', nextPage.slice(9, 12));
    flipLL.classList.add('anim-ll-exit-bwd');
    flipRR.classList.add('anim-rr-exit-bwd');
  }

  setTimeout(() => {
    // Reset all flippers to base state.
    flipLL.className = 'panel-flipper';
    flipLR.className = 'panel-flipper';
    flipRL.className = 'panel-flipper';
    flipRR.className = 'panel-flipper';

    // Advance page — updates all front grids.
    currentPage = target;
    renderPanels();
    updatePageDisplay();

    /*
     * Phase 2 — the entering flippers animate in as the "other side".
     * Their back grids still hold the old page content, which remains
     * visible behind the entering flipper — no empty area.
     *
     * Hide the entering flippers synchronously (same paint batch as
     * renderPanels) so their new content never flashes at 0° before
     * the animation CSS positions them at 90°.
     */
    if (dir > 0) {
      flipLL.style.visibility = 'hidden';
      flipRR.style.visibility = 'hidden';
    } else {
      flipLR.style.visibility = 'hidden';
      flipRL.style.visibility = 'hidden';
    }

    requestAnimationFrame(() => {
      if (dir > 0) {
        flipLL.style.visibility = '';
        flipRR.style.visibility = '';
        flipLL.classList.add('anim-ll-enter-fwd');
        flipRR.classList.add('anim-rr-enter-fwd');
      } else {
        flipLR.style.visibility = '';
        flipRL.style.visibility = '';
        flipLR.classList.add('anim-lr-enter-bwd');
        flipRL.classList.add('anim-rl-enter-bwd');
      }

      setTimeout(() => {
        flipLL.className = 'panel-flipper';
        flipLR.className = 'panel-flipper';
        flipRL.className = 'panel-flipper';
        flipRR.className = 'panel-flipper';
        syncBackGrids();
        isAnimating = false;
      }, ANIM_MS);
    });
  }, ANIM_MS);
}

/* ── Keypad input ────────────────────────────────────────────────────────── */

function pressDigit(digit) {
  // If in cooldown, show remaining time and block input
  if (cooldownEndsAt !== null) {
    const secsLeft = Math.max(0, (cooldownEndsAt - Date.now()) / 1000);
    const minsLeft = Math.ceil(secsLeft / 60);
    playSound('cooldown');
    ledFlash(minsLeft + 'MIN', 'error', 1800);
    return;
  }

  if (inputBuf.length >= INPUT_LEN) return;

  playSound('digit');

  inputBuf += digit;
  ledSet(inputBuf.padEnd(INPUT_LEN, '_'));

  if (inputBuf.length === INPUT_LEN) {
    const albumNum = parseInt(inputBuf.slice(0, 2), 10);
    const songNum  = parseInt(inputBuf.slice(2, 4), 10);
    inputBuf = '';
    submitSelection(albumNum, songNum);
  }
}

/* ── Queue submission ────────────────────────────────────────────────────── */

async function submitSelection(albumNum, songNum) {
  try {
    const res  = await fetch('/api/queue/add', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ album: albumNum, song: songNum }),
    });
    const data = await res.json();

    if (!res.ok) {
      if (data.cooldown) {
        startCooldown(data.cooldown_seconds);
        const mins = Math.ceil(data.cooldown_seconds / 60);
        ledFlash(mins + 'MIN', 'error', 2200);
      } else {
        const code = (data.error || 'ERR ').slice(0, 4).toUpperCase().padEnd(4, ' ');
        ledFlash(code, 'error', 2200);
      }
      return;
    }

    playSound('accept');
    ledFlash('THKU', 'ok', 1600);
    if (data.cooldown_seconds > 0) startCooldown(data.cooldown_seconds);
    refreshStatus();

  } catch {
    ledFlash('ERR ', 'error', 2200);
  }
}

/* ── Cooldown helpers ────────────────────────────────────────────────────── */

function startCooldown(secondsRemaining) {
  clearTimeout(cooldownTimer);
  cooldownEndsAt = Date.now() + secondsRemaining * 1000;
  cooldownTimer  = setTimeout(onCooldownEnd, secondsRemaining * 1000);
}

function onCooldownEnd() {
  cooldownEndsAt = null;
  cooldownTimer  = null;
  // Fetch restored credit count from server, then flash "+XX" in green
  fetch('/api/status')
    .then(r => r.json())
    .then(d => {
      const n = String(d.max_credits || d.credits || 0).padStart(2, '0');
      ledFlash('+' + n, 'ok', 1000);
    })
    .catch(() => ledFlash('+  ', 'ok', 1000));
}

/* ── LED helpers ─────────────────────────────────────────────────────────── */

let ledResetTimer = null;

function ledSet(text, cls = '') {
  const el = document.getElementById('led');
  if (!el) return;
  el.textContent = String(text).slice(0, INPUT_LEN);
  el.className   = 'led-screen' + (cls ? ' led-' + cls : '');
}

function ledFlash(text, cls, ms) {
  clearTimeout(ledResetTimer);
  ledSet(text, cls);
  ledResetTimer = setTimeout(() => ledSet('____'), ms);
}

/* ── Now-playing display ─────────────────────────────────────────────────── */

const npTrackEl   = document.getElementById('np-track');
const npArtistEl  = document.getElementById('np-artist');
const npCreditsEl = document.getElementById('np-credits');
const npPageEl    = document.getElementById('np-page');

function setNpLine(el, text) {
  const inner = el.querySelector('.np-line-inner');
  inner.textContent = text || '';
  el.classList.remove('scrolling');
  requestAnimationFrame(() => {
    const overflow = inner.offsetWidth - el.clientWidth;
    if (overflow > 0) {
      el.style.setProperty('--np-scroll', `-${overflow}px`);
      el.classList.add('scrolling');
    }
  });
}

function updateNowPlaying(np) {
  if (np && np.song_title) {
    setNpLine(npTrackEl,  np.song_title);
    setNpLine(npArtistEl, np.artist || np.album_name || '');
  } else {
    setNpLine(npTrackEl,  '');
    setNpLine(npArtistEl, '');
  }
}

function updateCredits(credits) {
  npCreditsEl.textContent = 'Credits ' + String(credits).padStart(2, '0');
}

function updatePageDisplay() {
  npPageEl.textContent = 'Page ' + (currentPage + 1) + '/' + totalPages;
}

async function refreshStatus() {
  try {
    const res = await fetch('/api/status');
    if (res.ok) {
      const data = await res.json();
      updateNowPlaying(data.now_playing);
      updateCredits(data.credits);
    }
  } catch { /* non-fatal */ }
}

/* ── Boot ────────────────────────────────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  init();
  refreshStatus();
  setInterval(refreshStatus, 3000);
});
