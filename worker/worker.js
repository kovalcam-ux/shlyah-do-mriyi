// Cloudflare Worker — проксі до Anthropic API для гри «Шлях до мрії».
// Секретний ключ зберігається у змінній середовища ANTHROPIC_API_KEY (Cloudflare dashboard),
// у код він НЕ потрапляє. Запити приймаються лише з домену гри.

const ALLOWED_ORIGIN = "https://kovalcam-ux.github.io";
const ANTHROPIC_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const MODEL = "claude-haiku-4-5-20251001"; // дешева/швидка модель (Haiku 4.5)

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin) },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const ok = origin === ALLOWED_ORIGIN;
    const corsOrigin = ok ? origin : ALLOWED_ORIGIN;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(corsOrigin) });
    }
    if (!ok) {
      return json({ error: "Forbidden origin" }, 403, ALLOWED_ORIGIN);
    }
    if (!env.ANTHROPIC_API_KEY) {
      return json({ error: "Server not configured: missing ANTHROPIC_API_KEY" }, 500, origin);
    }

    const headers = {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": ANTHROPIC_VERSION,
    };

    // GET — допоміжне: список доступних моделей (для перевірки на тесті)
    if (request.method === "GET") {
      const r = await fetch(ANTHROPIC_BASE + "/v1/models", { headers });
      const t = await r.text();
      return new Response(t, { status: r.status, headers: { "Content-Type": "application/json", ...cors(origin) } });
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405, origin);
    }

    let body;
    try { body = await request.json(); }
    catch (e) { return json({ error: "Invalid JSON" }, 400, origin); }

    body.model = MODEL;                                   // централізовано задаємо модель
    if (!body.max_tokens || body.max_tokens > 1500) body.max_tokens = 1000;

    const r = await fetch(ANTHROPIC_BASE + "/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const t = await r.text();
    return new Response(t, { status: r.status, headers: { "Content-Type": "application/json", ...cors(origin) } });
  },
};
