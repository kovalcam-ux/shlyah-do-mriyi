// Cloudflare Worker — проксі до Anthropic API для гри «Шлях до мрії».
// Секрети задаються в Cloudflare (wrangler secret put), у код вони НЕ потрапляють:
//   ANTHROPIC_API_KEY — ключ Anthropic;
//   ACCESS_CODE       — код доступу, який гравець вводить у грі.
// Origin лишається тільки для CORS: захистом він не є, бо поза браузером підробляється.

const ALLOWED_ORIGIN = "https://kovalcam-ux.github.io";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const MODEL = "claude-haiku-4-5-20251001"; // дешева/швидка модель (Haiku 4.5)

const PER_IP_LIMIT = 30;                 // запитів з однієї IP...
const PER_IP_WINDOW_MS = 60 * 60 * 1000; // ...за годину (рахуються й спроби з невірним кодом)
const DAILY_LIMIT = 200;                 // загальна стеля успішно авторизованих запитів за добу
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROMPT_CHARS = 8000;
const MAX_TOKENS = 1000;

const CORS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Access-Code",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function json(obj, status, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

// Лічильник у Durable Object: один обʼєкт на IP плюс один спільний для добової стелі.
export class RateLimiter {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { limit, windowMs } = await request.json();
    const now = Date.now();
    const hits = ((await this.storage.get("hits")) || []).filter((t) => now - t < windowMs);
    const allowed = hits.length < limit;
    if (allowed) {
      hits.push(now);
      await this.storage.put("hits", hits);
      await this.storage.setAlarm(now + windowMs); // прибрати дані, коли вікно мине
    }
    const retryAfter = allowed ? 0 : Math.ceil((hits[0] + windowMs - now) / 1000);
    return Response.json({ allowed, retryAfter });
  }

  async alarm() {
    await this.storage.deleteAll();
  }
}

async function takeSlot(env, name, limit, windowMs) {
  const stub = env.LIMITER.get(env.LIMITER.idFromName(name));
  const r = await stub.fetch("https://limiter/", {
    method: "POST",
    body: JSON.stringify({ limit, windowMs }),
  });
  return r.json();
}

// Порівняння хешів за сталий час, щоб код не можна було вгадати за часом відповіді.
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))))
  );
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Приймаємо лише те, що реально шле гра: одне текстове повідомлення користувача.
// Решту полів (tools, system тощо) відкидаємо.
function cleanBody(body) {
  const m = body && Array.isArray(body.messages) && body.messages.length === 1 && body.messages[0];
  if (!m || m.role !== "user" || typeof m.content !== "string") return null;
  if (!m.content.trim() || m.content.length > MAX_PROMPT_CHARS) return null;
  const asked = Number(body.max_tokens);
  const max_tokens = Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_TOKENS) : MAX_TOKENS;
  return { model: MODEL, max_tokens, messages: [{ role: "user", content: m.content }] };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (!env.ANTHROPIC_API_KEY || !env.ACCESS_CODE || !env.LIMITER) {
      return json({ error: "not_configured" }, 500);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const perIp = await takeSlot(env, "ip:" + ip, PER_IP_LIMIT, PER_IP_WINDOW_MS);
    if (!perIp.allowed) {
      return json({ error: "rate_limited" }, 429, { "Retry-After": String(perIp.retryAfter) });
    }

    let code = request.headers.get("X-Access-Code") || "";
    try { code = decodeURIComponent(code); } catch (e) { code = ""; }
    if (!(await sameSecret(code, env.ACCESS_CODE))) return json({ error: "bad_code" }, 401);

    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json({ error: "too_large" }, 413);
    let body;
    try { body = cleanBody(JSON.parse(raw)); }
    catch (e) { body = null; }
    if (!body) return json({ error: "bad_request" }, 400);

    const daily = await takeSlot(env, "global", DAILY_LIMIT, DAY_MS);
    if (!daily.allowed) {
      return json({ error: "daily_limit" }, 429, { "Retry-After": String(daily.retryAfter) });
    }

    const r = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    });
    return new Response(await r.text(), {
      status: r.status,
      headers: { "Content-Type": "application/json", ...CORS },
    });
  },
};
