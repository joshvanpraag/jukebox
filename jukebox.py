#!/usr/bin/env python3
"""
Jukebox — AMI Rowe Laserstar-style local CD jukebox web application.
Run with:  python jukebox.py

Music directory layout:
  music/
    01 - Album Name/
        cover.jpg          ← album art (also: cover.png, folder.jpg)
        01 - Track Name.mp3
        02 - Track Name.mp3
    02 - Another Album/
        ...
"""

import json
import logging
import math
import re
import socket
import threading
import time
import uuid
from pathlib import Path

import pygame
from flask import (Flask, abort, jsonify, redirect, render_template,
                   request, send_file, session, url_for)
from mutagen.id3 import ID3, TPE1, TPE2, TIT2

import config

# ── App setup ────────────────────────────────────────────────────────────────

app = Flask(__name__)
app.secret_key = config.SECRET_KEY

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-7s  %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger(__name__)

# ── Shared state ─────────────────────────────────────────────────────────────

albums: list[dict] = []         # read-only after startup

# ── Sort state ────────────────────────────────────────────────────────────────

_SORT_FILE = Path(__file__).with_name("sort_order.json")
sort_mode: str       = "alpha"   # "alpha" | "manual"
sort_order: list[int] = []       # album numbers in manual display order
sort_lock = threading.Lock()


def _load_sort() -> None:
    global sort_mode, sort_order
    try:
        data = json.loads(_SORT_FILE.read_text())
        sort_mode  = data.get("mode", "alpha")
        sort_order = [int(n) for n in data.get("order", [])]
    except Exception:
        sort_mode, sort_order = "alpha", []


def _save_sort() -> None:
    _SORT_FILE.write_text(json.dumps({"mode": sort_mode, "order": sort_order}))


def _sorted_albums() -> list[dict]:
    """Return albums in the current display order."""
    alpha = sorted(albums, key=lambda a: (a["artist"].lower(), a["name"].lower()))
    with sort_lock:
        mode  = sort_mode
        order = list(sort_order)
    if mode != "manual" or not order:
        return alpha
    by_num = {a["number"]: a for a in albums}
    seen: set[int] = set()
    result: list[dict] = []
    for num in order:
        if num in by_num and num not in seen:
            result.append(by_num[num])
            seen.add(num)
    # Append any albums added since the order was last saved
    for a in alpha:
        if a["number"] not in seen:
            result.append(a)
    return result


user_credits: dict[str, int] = {}
user_cooldown_until: dict[str, float] = {}   # sid -> unix timestamp (0 = no cooldown)
credits_lock = threading.Lock()

current_default_credits: int = config.DEFAULT_CREDITS   # admin-adjustable at runtime

play_queue: list[dict] = []
queue_lock = threading.Lock()

# ── Album scanner ─────────────────────────────────────────────────────────────

_DIR_RE      = re.compile(r"^(\d+)\s*[-–]\s*(.+)$")
_DIR_ART_RE  = re.compile(r"^(.+)\s*[-–]\s*(.+)$")
_SONG_RE     = re.compile(r"^(\d+)\s*[-–]\s*(.+)$")
_ART_NAMES = (
    "cover.jpg", "cover.jpeg", "cover.png",
    "folder.jpg", "folder.jpeg", "folder.png",
)


def _read_id3(path: Path) -> tuple[str | None, str | None]:
    title = artist = None
    try:
        tags = ID3(path)
        if TIT2 in tags and tags[TIT2].text:
            title = tags[TIT2].text[0].strip() or None
        if TPE1 in tags and tags[TPE1].text:
            artist = tags[TPE1].text[0].strip() or None
    except Exception:
        pass
    return title, artist


def _album_artist(album_dir: Path) -> str:
    for mp3 in sorted(album_dir.glob("*.mp3"))[:1]:
        try:
            tags = ID3(mp3)
            for frame_cls in (TPE2, TPE1):
                if frame_cls in tags and tags[frame_cls].text:
                    return tags[frame_cls].text[0].strip()
        except Exception:
            pass
    return ""


_FLAT_RE = re.compile(r"^(\d+)\s*[-–]\s*(.+?)\s*[-–]\s*(.+)$")


def _read_album_tag(path: Path) -> str | None:
    try:
        from mutagen.id3 import TALB
        tags = ID3(path)
        if TALB in tags and tags[TALB].text:
            return tags[TALB].text[0].strip() or None
    except Exception:
        pass
    return None


def _scan_subdir_album(subdir: Path, num: int, name: str, folder_artist: str = "") -> dict | None:
    """Scan a single album subdirectory and return an album dict."""
    art_path: str | None = None
    for art_name in _ART_NAMES:
        candidate = subdir / art_name
        if candidate.exists():
            art_path = str(candidate)
            break

    songs: list[dict] = []
    song_auto = 0
    for mp3 in sorted(subdir.glob("*.mp3")):
        song_auto += 1
        id3_title, id3_artist = _read_id3(mp3)
        mf = _FLAT_RE.match(mp3.stem)
        ms = _SONG_RE.match(mp3.stem)
        if mf:
            snum     = int(mf.group(1))
            fn_title = mf.group(3).strip()
        elif ms:
            snum     = int(ms.group(1))
            fn_title = ms.group(2).strip()
        else:
            snum     = song_auto
            fn_title = mp3.stem
        songs.append(dict(
            number   = snum,
            title    = id3_title or fn_title,
            artist   = id3_artist or "",
            path     = str(mp3),
            filename = mp3.name,
        ))

    if not songs:
        log.warning("Album '%s' has no MP3 files — skipping.", subdir.name)
        return None

    id3_artist = _album_artist(subdir)
    return dict(
        number   = num,
        name     = name,
        artist   = id3_artist or folder_artist,
        art_path = art_path,
        songs    = songs,
    )


def _scan_flat_files(music_dir: Path, next_num: int) -> list[dict]:
    """
    Group flat MP3 files in the music/ root into albums.

    Tries to group by ID3 album tag first.  Falls back to treating all
    flat files as a single "Various" album, using track numbers from the
    filename prefix (NN - Artist - Title.mp3) where available.
    """
    flat = sorted(music_dir.glob("*.mp3"))
    if not flat:
        return []

    log.info("Found %d flat MP3 file(s) in music/ root — grouping into albums.", len(flat))

    # Collect per-file metadata
    file_meta: list[dict] = []
    for mp3 in flat:
        id3_title, id3_artist = _read_id3(mp3)
        album_tag = _read_album_tag(mp3)

        # Try filename pattern: NN - Artist - Title.mp3
        fm = _FLAT_RE.match(mp3.stem)
        if fm:
            snum     = int(fm.group(1))
            fn_artist = fm.group(2).strip()
            fn_title  = fm.group(3).strip()
        else:
            snum      = None
            fn_artist = ""
            fn_title  = mp3.stem

        file_meta.append(dict(
            path      = str(mp3),
            filename  = mp3.name,
            album_tag = album_tag,
            title     = id3_title or fn_title,
            artist    = id3_artist or fn_artist or "",
            snum      = snum,
        ))

    # Group by album tag
    from collections import defaultdict, OrderedDict
    groups: dict[str, list[dict]] = defaultdict(list)
    for fm in file_meta:
        key = fm["album_tag"] or "_UNGROUPED_"
        groups[key].append(fm)

    result: list[dict] = []
    album_auto = next_num

    for group_key, members in groups.items():
        album_name = group_key if group_key != "_UNGROUPED_" else "Tracks"
        # Deduce album artist from first member
        album_artist = members[0]["artist"] if members else ""

        songs: list[dict] = []
        for i, fm in enumerate(members, start=1):
            songs.append(dict(
                number   = fm["snum"] if fm["snum"] is not None else i,
                title    = fm["title"],
                artist   = fm["artist"],
                path     = fm["path"],
                filename = fm["filename"],
            ))
        songs.sort(key=lambda s: s["number"])

        result.append(dict(
            number   = album_auto,
            name     = album_name,
            artist   = album_artist,
            art_path = None,
            songs    = songs,
        ))
        album_auto += 1

    return result


def scan_albums(music_dir: Path) -> list[dict]:
    if not music_dir.exists():
        music_dir.mkdir(parents=True)
        log.warning("Created music/ — add album subdirectories then restart.")
        return []

    result: list[dict] = []
    auto_num = 0

    # ── Subdirectory albums (primary) ─────────────────────────────────────────
    for subdir in sorted(d for d in music_dir.iterdir() if d.is_dir()):
        m = _DIR_RE.match(subdir.name)
        folder_artist = ""
        if m:
            num  = int(m.group(1))
            name = m.group(2).strip()
        else:
            auto_num += 1
            num  = auto_num
            ma = _DIR_ART_RE.match(subdir.name)
            if ma:
                folder_artist = ma.group(1).strip()
                name          = ma.group(2).strip()
            else:
                name = subdir.name

        album = _scan_subdir_album(subdir, num, name, folder_artist)
        if album:
            result.append(album)
            auto_num = max(auto_num, num)

    # ── Flat MP3 files in music/ root (fallback grouping) ─────────────────────
    flat_albums = _scan_flat_files(music_dir, next_num=auto_num + 1)
    result.extend(flat_albums)

    result.sort(key=lambda a: a["number"])
    log.info("Loaded %d album(s) from %s", len(result), music_dir)
    return result


# ── Playback engine ───────────────────────────────────────────────────────────

class PlaybackEngine:
    def __init__(self):
        self._now_playing: dict | None = None
        self._lock   = threading.Lock()
        self._thread = threading.Thread(target=self._loop, daemon=True, name="playback")

    @property
    def now_playing(self) -> dict | None:
        with self._lock:
            return self._now_playing

    def start(self):
        try:
            pygame.mixer.init()
            log.info("Audio initialised (pygame %s).", pygame.version.ver)
        except Exception as exc:
            log.error("Audio init failed: %s — playback disabled.", exc)
        self._thread.start()

    def skip(self):
        try:
            pygame.mixer.music.stop()
        except Exception as exc:
            log.error("Skip error: %s", exc)

    def _loop(self):
        while True:
            try:
                busy = pygame.mixer.music.get_busy()
            except Exception:
                busy = False

            if not busy:
                next_item = None
                with queue_lock:
                    if play_queue:
                        next_item = play_queue.pop(0)

                if next_item:
                    try:
                        pygame.mixer.music.load(next_item["path"])
                        pygame.mixer.music.play()
                        with self._lock:
                            self._now_playing = next_item
                        log.info(
                            "Playing: A%02d/S%02d — %s",
                            next_item["album_number"],
                            next_item["song_number"],
                            next_item["song_title"],
                        )
                    except Exception as exc:
                        log.error("Playback error: %s", exc)
                        with self._lock:
                            self._now_playing = None
                else:
                    with self._lock:
                        self._now_playing = None

            time.sleep(0.5)


engine = PlaybackEngine()

# ── Session helpers ───────────────────────────────────────────────────────────

def _sid() -> str:
    if "sid" not in session:
        session["sid"] = str(uuid.uuid4())
    return session["sid"]


def _get_credits(sid: str) -> int:
    with credits_lock:
        return user_credits.get(sid, config.DEFAULT_CREDITS)


def _set_credits(sid: str, v: int) -> None:
    with credits_lock:
        user_credits[sid] = v


def _ensure_credits(sid: str) -> None:
    with credits_lock:
        user_credits.setdefault(sid, current_default_credits)


def _maybe_restore_credits(sid: str) -> None:
    """If this session's cooldown has expired, restore credits."""
    now = time.time()
    with credits_lock:
        cooldown_until = user_cooldown_until.get(sid, 0)
        if 0 < cooldown_until <= now:
            user_cooldown_until[sid] = 0
            user_credits[sid] = current_default_credits


# ── Public routes ─────────────────────────────────────────────────────────────

@app.route("/")
def index():
    sid = _sid()
    _ensure_credits(sid)
    return render_template("index.html")


@app.route("/api/albums")
def api_albums():
    """Return all albums with song lists (no filesystem paths), in display order."""
    safe = [
        dict(
            number  = a["number"],
            name    = a["name"],
            artist  = a["artist"],
            has_art = a["art_path"] is not None,
            songs   = [dict(number=s["number"], title=s["title"]) for s in a["songs"]],
        )
        for a in _sorted_albums()
    ]
    return jsonify(safe)


@app.route("/album-art/<int:num>")
def album_art(num: int):
    album = next((a for a in albums if a["number"] == num), None)
    if not album or not album["art_path"]:
        abort(404)
    return send_file(album["art_path"])


@app.route("/api/status")
def api_status():
    sid = _sid()
    _ensure_credits(sid)
    _maybe_restore_credits(sid)
    now = time.time()
    with credits_lock:
        cooldown_until = user_cooldown_until.get(sid, 0)
    cooldown_seconds = max(0, int(math.ceil(cooldown_until - now))) if cooldown_until > now else 0
    np = engine.now_playing
    with queue_lock:
        q = list(play_queue)
    return jsonify(
        now_playing      = np,
        queue            = [
            dict(
                album_number = i["album_number"],
                album_name   = i["album_name"],
                song_number  = i["song_number"],
                song_title   = i["song_title"],
            )
            for i in q
        ],
        credits          = _get_credits(sid),
        max_credits      = current_default_credits,
        cooldown_seconds = cooldown_seconds,
    )


@app.route("/api/queue/add", methods=["POST"])
def api_queue_add():
    sid = _sid()
    _ensure_credits(sid)
    _maybe_restore_credits(sid)

    # Check if session is in cooldown
    now = time.time()
    with credits_lock:
        cooldown_until = user_cooldown_until.get(sid, 0)
    if cooldown_until > now:
        secs_left = cooldown_until - now
        mins_left = math.ceil(secs_left / 60)
        return jsonify(error=f"{mins_left}MIN", cooldown=True, cooldown_seconds=int(secs_left)), 403

    credits = _get_credits(sid)
    if credits <= 0:
        return jsonify(error="NO CREDIT"), 403

    data      = request.get_json(silent=True) or {}
    album_num = data.get("album")
    song_num  = data.get("song")

    try:
        album_num = int(album_num)
        song_num  = int(song_num)
    except (TypeError, ValueError):
        return jsonify(error="INVALID"), 400

    album = next((a for a in albums if a["number"] == album_num), None)
    if not album:
        return jsonify(error="VOID"), 404

    song = next((s for s in album["songs"] if s["number"] == song_num), None)
    if not song:
        return jsonify(error="VOID"), 404

    with queue_lock:
        if len(play_queue) >= config.MAX_QUEUE_SIZE:
            return jsonify(error="QUEUE FULL"), 429
        play_queue.append(dict(
            album_number = album["number"],
            album_name   = album["name"],
            song_number  = song["number"],
            song_title   = song["title"],
            artist       = song["artist"] or album["artist"],
            path         = song["path"],
        ))

    new_credits = credits - 1
    _set_credits(sid, new_credits)

    # Start cooldown when credits reach zero
    cooldown_secs = 0
    if new_credits == 0:
        cooldown_secs = current_default_credits * 60
        with credits_lock:
            user_cooldown_until[sid] = time.time() + cooldown_secs
        log.info(
            "Session %s…  queued A%02d/S%02d (0 credits — cooldown started, %d min)",
            sid[:8], album_num, song_num, current_default_credits,
        )
    else:
        log.info(
            "Session %s…  queued A%02d/S%02d (%d credit(s) left)",
            sid[:8], album_num, song_num, new_credits,
        )

    return jsonify(ok=True, credits=new_credits, cooldown_seconds=cooldown_secs)


# ── Admin routes ──────────────────────────────────────────────────────────────

def _admin_ok() -> bool:
    return session.get("admin") is True


@app.route("/admin", methods=["GET", "POST"])
def admin_login():
    # Always require password — clear any existing admin session on each visit
    if request.method == "GET":
        session.pop("admin", None)
    error = None
    if request.method == "POST":
        if request.form.get("password", "") == config.ADMIN_PASSWORD:
            session["admin"] = True
            return redirect(url_for("admin_panel"))
        error = "Incorrect password."
    return render_template("admin_login.html", error=error)


@app.route("/admin/panel")
def admin_panel():
    if not _admin_ok():
        return redirect(url_for("admin_login"))
    np = engine.now_playing
    with queue_lock:
        q = list(play_queue)
    with credits_lock:
        n_sessions = len(user_credits)
    return render_template(
        "admin.html",
        now_playing     = np,
        queue           = q,
        n_sessions      = n_sessions,
        default_credits = current_default_credits,
    )


@app.route("/admin/skip",         methods=["POST"])
def admin_skip():
    if not _admin_ok(): return jsonify(error="Unauthorized"), 401
    engine.skip()
    return jsonify(ok=True)


@app.route("/admin/clear-queue",  methods=["POST"])
def admin_clear_queue():
    if not _admin_ok(): return jsonify(error="Unauthorized"), 401
    with queue_lock:
        play_queue.clear()
    engine.skip()
    return jsonify(ok=True)


@app.route("/admin/set-default-credits", methods=["POST"])
def admin_set_default_credits():
    global current_default_credits
    if not _admin_ok(): return jsonify(error="Unauthorized"), 401
    data = request.get_json(silent=True) or {}
    try:
        n = int(data.get("credits", 0))
        if n < 1 or n > 99:
            return jsonify(error="INVALID"), 400
    except (TypeError, ValueError):
        return jsonify(error="INVALID"), 400
    current_default_credits = n
    log.info("Default credits set to %d by admin.", n)
    return jsonify(ok=True, credits=n)


@app.route("/admin/logout", methods=["POST"])
def admin_logout():
    session.pop("admin", None)
    return redirect(url_for("admin_login"))


@app.route("/admin/sort", methods=["GET"])
def admin_get_sort():
    if not _admin_ok(): return jsonify(error="Unauthorized"), 401
    with sort_lock:
        mode  = sort_mode
        order = list(sort_order)
    album_list = [
        dict(number=a["number"], name=a["name"], artist=a["artist"])
        for a in _sorted_albums()
    ]
    return jsonify(mode=mode, order=order, albums=album_list)


@app.route("/admin/sort", methods=["POST"])
def admin_set_sort():
    global sort_mode, sort_order
    if not _admin_ok(): return jsonify(error="Unauthorized"), 401
    data = request.get_json(silent=True) or {}
    mode  = data.get("mode", "alpha")
    order = data.get("order", [])
    if mode not in ("alpha", "manual"):
        return jsonify(error="INVALID"), 400
    valid_nums = {a["number"] for a in albums}
    order = [int(n) for n in order if int(n) in valid_nums]
    with sort_lock:
        sort_mode  = mode
        sort_order = order
    _save_sort()
    log.info("Sort mode set to '%s' (%d albums in order).", mode, len(order))
    return jsonify(ok=True)


# ── Entry point ───────────────────────────────────────────────────────────────

def _local_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


if __name__ == "__main__":
    albums = scan_albums(Path(config.MUSIC_DIR))
    _load_sort()
    engine.start()

    ip = _local_ip()
    print()
    print("  ♪  Jukebox is running!")
    print(f"     Local:    http://localhost:{config.PORT}")
    print(f"     Network:  http://{ip}:{config.PORT}")
    print(f"     Admin:    http://{ip}:{config.PORT}/admin")
    print()

    app.run(host="0.0.0.0", port=config.PORT, debug=False, use_reloader=False)
