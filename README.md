# Doplk

Anonymous two-way chat on Cloudflare Workers (worker `sirdeny`), D1 (`doplk-chat`), Turnstile, and Cloudflare Access for `/admin`.

Secrets (Worker settings, never in Git): `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `ADMIN_EMAIL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`.

Deploy: push to `main` (Workers Builds). Optional media: `public/media/background.mp4`, `public/media/music.mp3`.
