// @ts-nocheck
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET: string;
  ADMIN_PASSWORD: string;
  ADMIN_PATH: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MESSAGE_LIMIT = 1000;
const VISITOR_COOLDOWN_MS = 5000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY"
    }
  });
}

function cleanMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const message = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();

  if (!message || message.length > MESSAGE_LIMIT) return null;
  return message;
}

function validThreadId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 12_000) return null;

  try {
    const value = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

// Admin login: one password stored as a Worker secret, and a signed session cookie.
// Changing ADMIN_PASSWORD signs out every existing session.
const SESSION_COOKIE = "__Host-admin";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 12;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

async function hmac(key: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Compare without leaking how many leading characters matched.
function safeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length || 0);
  return diff === 0;
}

function adminPassword(env: Env): string {
  const password = String(env.ADMIN_PASSWORD || "");
  return password.length >= MIN_PASSWORD_LENGTH ? password : "";
}

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const password = adminPassword(env);
  if (!password) return false;

  const cookie = (request.headers.get("cookie") || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (!cookie) return false;

  const [expires, signature] = cookie.slice(SESSION_COOKIE.length + 1).split(".");
  if (!signature || !(Number(expires) > Date.now())) return false;

  return safeEqual(signature, await hmac(password, `session:${expires}`));
}

function sessionCookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

async function login(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request)) return json({ ok: false, error: "Invalid request origin." }, 403);

  const password = adminPassword(env);
  if (!password) {
    return json({ ok: false, error: `Set the ADMIN_PASSWORD secret (at least ${MIN_PASSWORD_LENGTH} characters).` }, 503);
  }

  const body = await readJson(request);
  if (!body || typeof body.password !== "string") {
    return json({ ok: false, error: "Invalid request body." }, 400);
  }

  if (!(await verifyTurnstile(request, body.turnstileToken, env, "admin_login"))) {
    return json({ ok: false, error: "Verification failed. Please try again." }, 403);
  }

  const now = Date.now();
  const ip = await hmac(password, `ip:${request.headers.get("cf-connecting-ip") || "unknown"}`);

  // Count the attempt before checking it, so parallel guesses cannot skip the limit.
  await env.DB.prepare("DELETE FROM login_attempts WHERE created_at <= ?")
    .bind(now - LOGIN_WINDOW_MS).run();
  await env.DB.prepare("INSERT INTO login_attempts (ip, created_at) VALUES (?, ?)")
    .bind(ip, now).run();
  const attempts = await env.DB.prepare("SELECT COUNT(*) AS total FROM login_attempts WHERE ip = ?")
    .bind(ip).first();

  if (Number(attempts?.total || 0) > LOGIN_MAX_ATTEMPTS) {
    return json({ ok: false, error: "Too many attempts. Try again in 15 minutes." }, 429);
  }

  if (!safeEqual(await hmac(password, body.password), await hmac(password, password))) {
    return json({ ok: false, error: "Wrong password." }, 401);
  }

  await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();

  const expires = now + SESSION_SECONDS * 1000;
  const response = json({ ok: true });
  response.headers.set(
    "set-cookie",
    sessionCookie(`${expires}.${await hmac(password, `session:${expires}`)}`, SESSION_SECONDS)
  );
  return response;
}

function logout(request: Request): Response {
  if (!sameOrigin(request)) return json({ ok: false, error: "Invalid request origin." }, 403);
  const response = json({ ok: true });
  response.headers.set("set-cookie", sessionCookie("", 0));
  return response;
}

async function verifyTurnstile(
  request: Request,
  token: unknown,
  env: Env,
  action: string
): Promise<boolean> {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 2048 ||
    !env.TURNSTILE_SECRET
  ) {
    return false;
  }

  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: env.TURNSTILE_SECRET,
          response: token,
          idempotency_key: crypto.randomUUID()
        })
      }
    );

    if (!response.ok) return false;

    const result = await response.json();
    const expectedHostname = new URL(request.url).hostname;

    return (
      result?.success === true &&
      result?.action === action &&
      result?.hostname === expectedHostname
    );
  } catch {
    return false;
  }
}

async function getVisitorMessages(env: Env, threadId: string): Promise<Response> {
  const result = await env.DB.prepare(
    "SELECT id, sender, body, created_at FROM messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 200"
  ).bind(threadId).all();

  const messages = (result.results || []).reverse();
  return json({ ok: true, messages });
}

async function sendVisitorMessage(
  request: Request,
  env: Env
): Promise<Response> {
  if (!sameOrigin(request)) return json({ ok: false, error: "Invalid request origin." }, 403);

  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET) {
    return json({ ok: false, error: "Chat verification is not configured yet." }, 503);
  }

  const body = await readJson(request);
  if (!body) return json({ ok: false, error: "Invalid request body." }, 400);

  const threadId = body.threadId;
  const message = cleanMessage(body.message);

  if (!validThreadId(threadId)) {
    return json({ ok: false, error: "Invalid chat session. Refresh the page and try again." }, 400);
  }

  if (!message) {
    return json({ ok: false, error: "Write a message of up to 1000 characters." }, 400);
  }

  const verified = await verifyTurnstile(request, body.turnstileToken, env, "send_message");
  if (!verified) {
    return json({ ok: false, error: "Verification failed. Please try again." }, 403);
  }

  const now = Date.now();

  await env.DB.prepare(
    "INSERT OR IGNORE INTO threads (id, created_at, updated_at) VALUES (?, ?, ?)"
  ).bind(threadId, now, now).run();

  // Atomic compare-and-set prevents rapid repeat sends from one anonymous session.
  const gate = await env.DB.prepare(
    "UPDATE threads SET last_visitor_at = ? WHERE id = ? AND (last_visitor_at IS NULL OR last_visitor_at <= ?)"
  ).bind(now, threadId, now - VISITOR_COOLDOWN_MS).run();

  if (Number(gate.meta?.changes || 0) !== 1) {
    return json({ ok: false, error: "Please wait a few seconds before sending another message." }, 429);
  }

  const messageId = crypto.randomUUID();

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO messages (id, thread_id, sender, body, created_at) VALUES (?, ?, 'visitor', ?, ?)"
    ).bind(messageId, threadId, message, now),
    env.DB.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").bind(now, threadId)
  ]);

  return json({
    ok: true,
    message: { id: messageId, sender: "visitor", body: message, created_at: now }
  }, 201);
}

async function listAdminThreads(env: Env): Promise<Response> {
  const result = await env.DB.prepare(
    "SELECT t.id, t.updated_at, " +
    "(SELECT body FROM messages WHERE thread_id = t.id ORDER BY created_at DESC LIMIT 1) AS last_message, " +
    "(SELECT COUNT(*) FROM messages WHERE thread_id = t.id AND sender = 'visitor' AND created_at > t.owner_last_read_at) AS unread_count " +
    "FROM threads t " +
    "WHERE EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id) " +
    "ORDER BY t.updated_at DESC LIMIT 100"
  ).all();

  return json({ ok: true, threads: result.results || [] });
}

async function getAdminMessages(
  env: Env,
  threadId: string
): Promise<Response> {
  if (!validThreadId(threadId)) return json({ ok: false, error: "Invalid chat session." }, 400);

  const now = Date.now();
  await env.DB.prepare(
    "UPDATE threads SET owner_last_read_at = ? WHERE id = ?"
  ).bind(now, threadId).run();

  const result = await env.DB.prepare(
    "SELECT id, sender, body, created_at FROM messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 300"
  ).bind(threadId).all();

  return json({ ok: true, messages: (result.results || []).reverse() });
}

async function sendOwnerReply(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request)) return json({ ok: false, error: "Invalid request origin." }, 403);

  const body = await readJson(request);
  if (!body) return json({ ok: false, error: "Invalid request body." }, 400);

  const threadId = body.threadId;
  const message = cleanMessage(body.message);

  if (!validThreadId(threadId) || !message) {
    return json({ ok: false, error: "A valid chat and message are required." }, 400);
  }

  const thread = await env.DB.prepare(
    "SELECT id FROM threads WHERE id = ?"
  ).bind(threadId).first();

  if (!thread) return json({ ok: false, error: "Chat session not found." }, 404);

  const now = Date.now();
  const messageId = crypto.randomUUID();

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO messages (id, thread_id, sender, body, created_at) VALUES (?, ?, 'owner', ?, ?)"
    ).bind(messageId, threadId, message, now),
    env.DB.prepare("UPDATE threads SET updated_at = ?, owner_last_read_at = ? WHERE id = ?")
      .bind(now, now, threadId)
  ]);

  return json({
    ok: true,
    message: { id: messageId, sender: "owner", body: message, created_at: now }
  }, 201);
}

async function handleAdminApi(
  request: Request,
  env: Env,
  path: string
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && path === "/api/threads") {
    return listAdminThreads(env);
  }

  if (request.method === "GET" && path === "/api/messages") {
    const threadId = url.searchParams.get("thread");
    if (!validThreadId(threadId)) return json({ ok: false, error: "Invalid chat session." }, 400);
    return getAdminMessages(env, threadId);
  }

  if (request.method === "POST" && path === "/api/messages") {
    return sendOwnerReply(request, env);
  }

  return json({ ok: false, error: "Not found." }, 404);
}

// Everything else in public/ is private: only these files are served to anyone.
const PUBLIC_FILES = new Set(["/", "/app.js", "/styles.css", "/media/background.mp4", "/media/music.mp3"]);

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }
  });
}

// The admin address is a secret so it does not appear in the public repository.
function adminBase(env: Env): string {
  const name = String(env.ADMIN_PATH || "").trim().replace(/^\/+|\/+$/g, "");
  return /^[A-Za-z0-9_-]{6,64}$/.test(name) ? `/${name}` : "";
}

async function panelFile(request: Request, env: Env, name: string): Promise<Response> {
  const file = await env.ASSETS.fetch(new Request(new URL(`/_panel/${name}`, request.url), request));
  const headers = new Headers(file.headers);
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(file.body, { status: file.status, headers });
}

// "path" is the part after the secret admin address.
async function handleAdmin(request: Request, env: Env, base: string, path: string): Promise<Response> {
  const method = request.method;

  // A trailing slash keeps the page's relative links inside the admin address.
  if (path === "") return Response.redirect(new URL(`${base}/`, request.url).href, 308);

  if (path === "/api/login" && method === "POST") return login(request, env);
  if (path === "/api/logout" && method === "POST") return logout(request);

  if (method === "GET" && (path === "/panel.css" || path === "/login.js")) {
    return panelFile(request, env, path.slice(1));
  }

  const signedIn = await isAdmin(request, env);

  // Extensionless names, because Static Assets redirects "*.html".
  if (path === "/" && method === "GET") return panelFile(request, env, signedIn ? "panel" : "login");

  if (path.startsWith("/api/")) {
    if (!signedIn) return json({ ok: false, error: "Please sign in again." }, 401);
    return handleAdminApi(request, env, path);
  }

  if (path === "/panel.js" && method === "GET" && signedIn) return panelFile(request, env, "panel.js");

  return notFound();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/config" && request.method === "GET") {
        return json({ ok: true, turnstileSiteKey: env.TURNSTILE_SITE_KEY || "" });
      }

      if (path === "/api/messages" && request.method === "GET") {
        const threadId = url.searchParams.get("thread");
        if (!validThreadId(threadId)) return json({ ok: false, error: "Invalid chat session." }, 400);
        return await getVisitorMessages(env, threadId);
      }

      if (path === "/api/messages" && request.method === "POST") {
        return await sendVisitorMessage(request, env);
      }

      const base = adminBase(env);
      if (base && (path === base || path.startsWith(`${base}/`))) {
        return await handleAdmin(request, env, base, path.slice(base.length));
      }

      if (PUBLIC_FILES.has(path)) return env.ASSETS.fetch(request);

      return notFound();
    } catch {
      return json({ ok: false, error: "The server could not complete that request." }, 500);
    }
  }
};
