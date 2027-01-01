# Doplk

A small two-way anonymous chat website hosted entirely on Cloudflare Workers.

## Stack
- Cloudflare Workers + Static Assets
- Cloudflare D1
- Cloudflare Turnstile (server-side Siteverify)
- Cloudflare Access for the private `/admin` inbox

## Project status
Source code is in this repository. Cloudflare resources and secrets are intentionally not created or deployed by this commit.

## Media files
Place the files you supply here:
- `public/media/background.mp4`
- `public/media/music.mp3`

The UI works without either file; it uses a dark gradient fallback background.

## Setup
See [DEPLOYMENT.md](DEPLOYMENT.md) for the exact Cloudflare setup, bindings, and secrets.
