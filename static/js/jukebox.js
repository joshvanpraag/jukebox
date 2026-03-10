/**
 * jukebox.js — AMI Rowe Laserstar-style CD jukebox frontend
 *
 * Single flipper element that animates across the full viewing window.
 *
 * Forward (right arrow) — two 350 ms phases:
 *   Phase 1: flipper at right (left-center pivot) sweeps right edge toward viewer,
 *            revealing grid-right-back (next-right) behind it.
 *   Phase 2: flipper teleports to left (right-center pivot) and sweeps in from
 *            the post, carrying next-left content over the static left panel.
 *
 * Backward (left arrow) — mirror:
 *   Setup:   flipper moves to left carrying current-left; grid-left is silently
 *            updated to prev-left while hidden under the flipper.
 *   Phase 1: flipper at left (right-center pivot) sweeps left edge toward viewer,
 *            revealing the updated grid-left (prev-left).
 *   Phase 2: flipper teleports to right (left-center pivot) and sweeps in from
 *            the post, carrying prev-right content over the static right back panel.
 */

'use strict';

/* ── Constants ───────────────────────────────────────────────────────────── */

const ALBUMS_PER_PAGE = 4;
const ANIM_MS         = 350;
const INPUT_LEN       = 4;

/* ── Image cache ─────────────────────────────────────────────────────────── */

const imageCache = new Set();

function preloadPage(pageIndex) {
  const base = pageIndex * ALBUMS_PER_PAGE;
  albums.slice(base, base + ALBUMS_PER_PAGE).forEach(a => {
    if (a && a.has_art && !imageCache.has(a.number)) {
      const img = new Image();
      img.onload = () => imageCache.add(a.number);
      img.src = `/album-art/${a.number}`;
    }
  });
}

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
    preloadPage(0);
    preloadPage(1);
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

  fillGrid('grid-left',    page.slice(0, 2));
  fillGrid('grid-flipper', page.slice(2, 4));
}

function syncBackGrids() {
  const base = currentPage * ALBUMS_PER_PAGE;
  const page = albums.slice(base, base + ALBUMS_PER_PAGE);

  fillGrid('grid-right-back', page.slice(2, 4));
}

function fillGrid(id, subset) {
  const grid = document.getElementById(id);
  if (!grid) return;
  grid.innerHTML = '';
  for (let i = 0; i < 2; i++) {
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
    img.alt = album.name;
    if (imageCache.has(album.number)) {
      img.src = `/album-art/${album.number}`;
      img.classList.add('loaded');
    } else {
      img.onload = () => { img.classList.add('loaded'); imageCache.add(album.number); };
      img.onerror = () => img.classList.add('loaded');
      img.src = `/album-art/${album.number}`;
    }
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

/*
 * Single-flipper page turn. Two phases, each 350 ms.
 *
 * Forward (right arrow):
 *   Phase 1 — flipper at right, left-center pivot, rotateY(0 → -90°).
 *             grid-right-back is pre-filled with next-right and revealed.
 *   Phase 2 — flipper teleports to left, right-center pivot, rotateY(-90° → 0°).
 *             grid-flipper filled with next-left; sweeps over static grid-left.
 *   End     — grid-left updated (hidden under flipper), flipper reset to right
 *             with new right content.
 *
 * Backward (left arrow):
 *   Setup   — flipper content and position swap to left in the same paint frame
 *             as grid-left is updated to prev-left (hidden under flipper).
 *   Phase 1 — flipper at left, right-center pivot, rotateY(0 → +90°).
 *             Reveals updated grid-left (prev-left) as flipper sweeps away.
 *   Phase 2 — flipper teleports to right, left-center pivot, rotateY(+90° → 0°).
 *             grid-flipper filled with prev-right; sweeps over static grid-right-back.
 *   End     — flipper reset (content already correct).
 */
function navigate(dir) {
  if (isAnimating) return;

  const target = currentPage + dir;
  if (target < 0 || target >= totalPages) return;

  preloadPage(target);
  playSound('arrow');
  isAnimating = true;

  const flipper  = document.getElementById('flipper-main');
  const nextBase = target * ALBUMS_PER_PAGE;
  const nextPage = albums.slice(nextBase, nextBase + ALBUMS_PER_PAGE);
  const curBase  = currentPage * ALBUMS_PER_PAGE;
  const curPage  = albums.slice(curBase, curBase + ALBUMS_PER_PAGE);

  if (dir > 0) {
    /* ── FORWARD ──────────────────────────────────────────────────────── */

    // Pre-fill back panel with next-right (will be revealed during phase 1).
    fillGrid('grid-right-back', nextPage.slice(2, 4));
    // grid-flipper already shows curPage[2..3] from resting state.

    // Phase 1: flipper exits right side.
    flipper.classList.remove('at-left');
    flipper.classList.add('anim-fwd-p1');

    setTimeout(() => {
      // Midpoint: swap content + reposition to left.
      // Hide while teleporting so the position jump is invisible.
      flipper.style.visibility = 'hidden';
      flipper.className = 'flipper-main at-left';   // right-center pivot, left position
      fillGrid('grid-flipper', nextPage.slice(0, 2)); // next-left

      requestAnimationFrame(() => {
        flipper.style.visibility = '';
        flipper.classList.add('anim-fwd-p2');

        setTimeout(() => {
          // End: flipper now covers grid-left. Update grid-left while hidden.
          currentPage = target;
          const newPage = albums.slice(currentPage * ALBUMS_PER_PAGE, currentPage * ALBUMS_PER_PAGE + ALBUMS_PER_PAGE);

          fillGrid('grid-left', newPage.slice(0, 2));  // now hidden under flipper

          // Reset flipper to right side with new right content.
          flipper.style.visibility = 'hidden';
          flipper.className = 'flipper-main';
          fillGrid('grid-flipper', newPage.slice(2, 4));

          requestAnimationFrame(() => {
            flipper.style.visibility = '';
            updatePageDisplay();
            syncBackGrids();
            isAnimating = false;
          });
        }, ANIM_MS);
      });
    }, ANIM_MS);

  } else {
    /* ── BACKWARD ─────────────────────────────────────────────────────── */

    // In the same paint frame: move flipper to left showing current-left,
    // and update grid-left to prev-left (hidden under the flipper).
    // grid-right-back already holds curPage[3..5] from the last syncBackGrids.
    fillGrid('grid-flipper', curPage.slice(0, 2));   // match current-left visually
    flipper.className = 'flipper-main at-left';       // right-center pivot, left position
    fillGrid('grid-left', nextPage.slice(0, 2));     // prev-left (hidden under flipper)

    // Phase 1: flipper exits left side, revealing the updated grid-left.
    requestAnimationFrame(() => {
      flipper.classList.add('anim-bwd-p1');

      setTimeout(() => {
        // Midpoint: swap content + reposition to right.
        flipper.style.visibility = 'hidden';
        flipper.className = 'flipper-main';            // left-center pivot, right position
        fillGrid('grid-flipper', nextPage.slice(2, 4)); // prev-right

        requestAnimationFrame(() => {
          flipper.style.visibility = '';
          flipper.classList.add('anim-bwd-p2');

          setTimeout(() => {
            // End: flipper covers grid-right-back with prev-right content.
            currentPage = target;

            // Clean up: reset flipper class (content is already correct).
            flipper.style.visibility = 'hidden';
            flipper.className = 'flipper-main';

            requestAnimationFrame(() => {
              flipper.style.visibility = '';
              updatePageDisplay();
              syncBackGrids();
              isAnimating = false;
            });
          }, ANIM_MS);
        });
      }, ANIM_MS);
    });
  }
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

/* ── Small-screen mode ───────────────────────────────────────────────────── */

// React if admin toggles the setting in another tab
window.addEventListener('storage', e => {
  if (e.key === 'jukeboxSmallScreen') {
    document.documentElement.classList.toggle('small-screen', e.newValue === '1');
  }
});

/* ── Boot ────────────────────────────────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  init();
  refreshStatus();
  setInterval(refreshStatus, 3000);
});
