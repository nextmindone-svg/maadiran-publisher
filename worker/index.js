const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });

function corsHeaders(origin, allowedOrigin) {
  if (origin !== allowedOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin"
  };
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://nextmindone-svg.github.io";
    const cors = corsHeaders(origin, allowedOrigin);

    if (request.method === "OPTIONS") {
      if (origin !== allowedOrigin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (origin && origin !== allowedOrigin) return json({ ok: false, error: "origin_not_allowed" }, 403);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        ok: true,
        service: "maadiran-publisher-api",
        configured: {
          baleToken: Boolean(env.BALE_BOT_TOKEN),
          adminPassword: Boolean(env.ADMIN_PASSWORD)
        }
      }, 200, cors);
    }

    if (url.pathname !== "/api/send" || request.method !== "POST") {
      return json({ ok: false, error: "not_found" }, 404, cors);
    }

    if (!env.BALE_BOT_TOKEN || !env.ADMIN_PASSWORD) {
      return json({ ok: false, error: "service_not_configured" }, 503, cors);
    }

    const auth = request.headers.get("Authorization") || "";
    const suppliedPassword = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!safeEqual(suppliedPassword, env.ADMIN_PASSWORD)) {
      return json({ ok: false, error: "unauthorized" }, 401, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400, cors);
    }

    const message = typeof body?.text === "string" ? body.text.trim() : "";
    if (!message || message.length > 4096) {
      return json({ ok: false, error: "message_must_be_1_to_4096_characters" }, 400, cors);
    }

    try {
      const baleResponse = await fetch(
        "https://tapi.bale.ai/bot" + env.BALE_BOT_TOKEN + "/sendMessage",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.CHANNEL_ID || "@maadiranbojnourd",
            text: message
          })
        }
      );

      const result = await baleResponse.json();
      if (!baleResponse.ok || result?.ok !== true) {
        return json({ ok: false, error: "bale_api_rejected_message" }, 502, cors);
      }

      return json({
        ok: true,
        message: "پیام با موفقیت به کانال ارسال شد.",
        message_id: result?.result?.message_id ?? null
      }, 200, cors);
    } catch {
      return json({ ok: false, error: "bale_api_unavailable" }, 502, cors);
    }
  }
};
