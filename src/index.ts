// @ts-nocheck
import { createRemoteJWKSet, jwtVerify } from "jose";

type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET: string;
  ADMIN_EMAIL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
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

// Cloudflare Static Assets can sit behind an internal router that does not
// forward ctx.access. Verify the signed Access assertion at the Worker instead.
const accessJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const allowedEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  const teamDomain = String(env.ACCESS_TEAM_DOMAIN || "").trim().replace(/\/+$/, "");
  const audience = String(env.ACCESS_AUD || "").trim();
  const assertion = request.headers.get("cf-access-jwt-assertion");

  if (!allowedEmail || !teamDomain || !audience || !assertion) return false;

  try {
    const issuer = teamDomain.startsWith("https://") ? teamDomain : `https://${teamDomain}`;
    const keyUrl = new URL(`${issuer}/cdn-cgi/access/certs`);
    let jwks = accessJwksCache.get(issuer);
    if (!jwks) {
      jwks = createRemoteJWKSet(keyUrl);
      accessJwksCache.set(issuer, jwks);
    }

    const { payload } = await jwtVerify(assertion, jwks, {
      issuer,
      audience,
      algorithms: ["RS256"]
    });

    return typeof payload.email === "string" &&
      payload.email.trim().toLowerCase() === allowedEmail;
  } catch {
    return false;
  }
}

async function verifyTurnstile(
  request: Request,
  token: unknown,
  env: Env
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
      result?.action === "send_message" &&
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

  const verified = await verifyTurnstile(request, body.turnstileToken, env);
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

  if (request.method === "GET" && path === "/admin-api/threads") {
    return listAdminThreads(env);
  }

  if (request.method === "GET" && path === "/admin-api/messages") {
    const threadId = url.searchParams.get("thread");
    if (!validThreadId(threadId)) return json({ ok: false, error: "Invalid chat session." }, 400);
    return getAdminMessages(env, threadId);
  }

  if (request.method === "POST" && path === "/admin-api/messages") {
    return sendOwnerReply(request, env);
  }

  return json({ ok: false, error: "Not found." }, 404);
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

      // Cloudflare Access must protect /admin* at the edge. ctx.access is checked again here,
      // and the email must match the configured ADMIN_EMAIL secret.
      if (path.startsWith("/admin")) {
        if (!(await isAdmin(request, env))) {
          return new Response("Private admin area. Sign in with the authorized email.", {
            status: 403,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY"
            }
          });
        }

        if (path === "/admin" || path === "/admin/") {
          // Ask for "/admin": requesting "/admin.html" makes Static Assets redirect
          // back to "/admin", which loops forever.
          const page = await env.ASSETS.fetch(new Request(new URL("/admin", request.url), request));
          const headers = new Headers(page.headers);
          headers.set("cache-control", "no-store");
          headers.set("x-content-type-options", "nosniff");
          headers.set("x-frame-options", "DENY");
          return new Response(page.body, { status: page.status, headers });
        }

        if (path.startsWith("/admin-api/")) {
          return await handleAdminApi(request, env, path);
        }
      }

      return env.ASSETS.fetch(request);
    } catch {
      return json({ ok: false, error: "The server could not complete that request." }, 500);
    }
  }
};