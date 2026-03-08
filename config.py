# ── Jukebox Configuration ───────────────────────────────────────────────────
# Edit these values to customise your jukebox.

# Directory (relative to jukebox.py) containing your MP3 files.
MUSIC_DIR = "music"

# Number of song credits given to each new browser session.
DEFAULT_CREDITS = 3

# Maximum number of songs allowed in the queue at once.
MAX_QUEUE_SIZE = 50

# Password for the /admin panel.
ADMIN_PASSWORD = "jukebox"

# Network port the server listens on.
PORT = 5000

# Flask secret key — change this to any long random string.
# Sessions are invalidated (credits reset) when this value changes.
SECRET_KEY = "change-me-to-a-long-random-secret-string"
