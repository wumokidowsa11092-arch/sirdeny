# Doplk

Anonymous two-way chat on Cloudflare Workers (worker `sirdeny`), D1 (`doplk-chat`), Turnstile, and a password-protected admin page at a secret address.

Secrets (Worker settings, never in Git): `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `ADMIN_PASSWORD` (at least 12 characters), `ADMIN_PATH` (6-64 letters, digits, `-` or `_`).

Deploy: push to `main` (Workers Builds). Optional media: `public/media/background.mp4`, `public/media/music.mp3`.
