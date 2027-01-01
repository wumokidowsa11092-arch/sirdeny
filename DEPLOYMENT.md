# Doplk — Cloudflare setup

This project uses Cloudflare Workers + Static Assets + D1. It does not use Vercel or Cloudflare Pages.

## 1. Requirements

- Node.js 22.19.0 or newer.
- A Cloudflare account.
- Cloudflare Zero Trust / Access for the private inbox.
- A Turnstile widget for the public chat hostname.

Install the current Cloudflare CLI:

~~~sh
npm install --global cf@latest
~~~

Install this project's dependencies:

~~~sh
npm install
~~~

## 2. Create D1 and apply the schema

Create the database:

~~~sh
cf d1 create --name doplk-chat
~~~

Copy the database UUID from the result. In `cloudflare.config.ts`, set the D1 binding to that UUID:

~~~ts
DB: bindings.d1({
  id: "PASTE_THE_D1_DATABASE_UUID_HERE",
  name: "doplk-chat"
}),
~~~

Apply the initial schema to the remote D1 database:

~~~sh
cf d1 migrations apply PASTE_THE_D1_DATABASE_UUID_HERE --dir ./migrations
~~~

This creates the `threads` and `messages` tables. Keep the UUID; the Worker config needs it.

## 3. First deployment (to get the workers.dev hostname)

Deploy the Worker once:

~~~sh
npm run deploy
~~~

Cloudflare prints a URL similar to:

~~~text
https://doplk.YOUR_WORKERS_SUBDOMAIN.workers.dev
~~~

The site can load at this stage, but sending messages and opening the admin panel remain unavailable until the secrets and Access policy are configured below.

## 4. Configure Turnstile

Create a Turnstile widget in the Cloudflare dashboard. Add the exact hostname from Step 3 (without `https://`) to its allowed hostnames. The widget action must be:

~~~text
send_message
~~~

Set the widget's site key and secret key as Worker secrets. Never put the secret key in GitHub:

~~~sh
cf workers secrets update TURNSTILE_SITE_KEY --worker doplk
cf workers secrets update TURNSTILE_SECRET --worker doplk
~~~

The CLI prompts for each value and masks secret input.

## 5. Protect the private inbox with Cloudflare Access

In Cloudflare Zero Trust:

1. Open **Access → Applications** and add a **Self-hosted** application.
2. Set the application hostname to the Worker's exact `workers.dev` hostname from Step 3.
3. Set the application path to `/admin*`.
4. Add an **Allow** policy for only the email address you will use as the admin.
5. Save the application.
6. Open its settings and copy the **Application Audience (AUD) Tag**. Also note your Zero Trust team domain, for example `your-team.cloudflareaccess.com`.

Do not protect the entire hostname: only `/admin*` should require Access, so public visitors can use the chat without signing in.

Set the admin email, team domain, and Application AUD as Worker secrets:

~~~sh
cf workers secrets update ADMIN_EMAIL --worker doplk
cf workers secrets update ACCESS_TEAM_DOMAIN --worker doplk
cf workers secrets update ACCESS_AUD --worker doplk
~~~

When prompted:
- `ADMIN_EMAIL`: the exact email in your Access Allow policy.
- `ACCESS_TEAM_DOMAIN`: your team domain, with or without the `https://` prefix.
- `ACCESS_AUD`: the application's AUD tag.

The Worker independently verifies the signed `Cf-Access-Jwt-Assertion` against Cloudflare's public signing keys and checks issuer, audience, expiry, and the exact `ADMIN_EMAIL` match. This avoids relying on `ctx.access`, which is not forwarded to a Worker behind the Static Assets internal router.

## 6. Deploy the configured version

After the D1 binding, migration, Turnstile, and Access secrets are ready, deploy again:

~~~sh
npm run deploy
~~~

Public chat: `https://doplk.YOUR_WORKERS_SUBDOMAIN.workers.dev/`

Private inbox: `https://doplk.YOUR_WORKERS_SUBDOMAIN.workers.dev/admin`

## 7. Add your media

Add the files to these exact repository paths:

- `public/media/background.mp4` — looping background video.
- `public/media/music.mp3` — optional background music.

Commit and push those files, then deploy again:

~~~sh
npm run deploy
~~~

The site works without either file. The video is muted and loops in the background. Audio starts only after a visitor taps **Enable music**.

## Local development

~~~sh
npm run dev
~~~

For local Turnstile testing, create a widget that also allows `localhost` and use its values in a local `.dev.vars` file. Never commit that file:

~~~text
TURNSTILE_SITE_KEY="your-local-site-key"
TURNSTILE_SECRET="your-local-secret-key"
ADMIN_EMAIL="your-authorized-email"
ACCESS_TEAM_DOMAIN="your-team.cloudflareaccess.com"
ACCESS_AUD="your-access-application-aud-tag"
~~~

## Security behavior

- Visitors get a random anonymous session ID in browser storage; no visitor account is created.
- Visitors can resume the same conversation on the same browser/device. Clearing that browser's storage loses the session ID.
- Every visitor message must pass server-side Turnstile Siteverify, including the expected action and hostname.
- Visitor sends have a five-second per-session cooldown and a 1000-character limit.
- The admin page and admin API require a valid Cloudflare Access JWT for the configured application and the exact authorized admin email.
- Messages are stored in D1.
