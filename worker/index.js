const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });

function corsHeaders(origin, allowedOrigin) {
  if (origin !== allowedOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function authorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  return safeEqual(header.startsWith("Bearer ") ? header.slice(7) : "", env.ADMIN_PASSWORD || "");
}
async function bale(env, method, payload) {
  const response = await fetch("https://tapi.bale.ai/bot" + env.BALE_BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result?.ok !== true) {
    const error = new Error(result?.description || "bale_api_rejected_request");
    error.status = response.status || 502;
    throw error;
  }
  return result.result;
}
const CHAT = env => env.CHANNEL_ID || "@maadiranbojnourd";
const QUEUE_PREFIX = "job:"; // durable scheduled publishing queue
const allowedManagementMethods = new Set([
  "getChat", "getChatAdministrators", "getChatMembersCount", "getChatMember",
  "createChatInviteLink", "exportChatInviteLink", "revokeChatInviteLink",
  "pinChatMessage", "unpinChatMessage", "unpinAllChatMessages",
  "deleteMessage", "editMessageText", "setChatTitle", "setChatDescription",
  "banChatMember", "unbanChatMember", "restrictChatMember", "promoteChatMember"
]);

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}
async function queueList(env) {
  const page = await env.QUEUE.list({ prefix: QUEUE_PREFIX, limit: 1000 });
  const jobs = await Promise.all(page.keys.map(async key => {
    const value = await env.QUEUE.get(key.name, "json");
    return value ? { id: key.name.slice(QUEUE_PREFIX.length), ...value } : null;
  }));
  return jobs.filter(Boolean).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
}
async function sendQueued(env, job) {
  if (job.photoUrl) {
    return await bale(env, "sendPhoto", {
      chat_id: CHAT(env), photo: job.photoUrl, caption: job.text || undefined
    });
  }
  return await bale(env, "sendMessage", { chat_id: CHAT(env), text: job.text });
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
        ok: true, service: "maadiran-publisher-api",
        configured: { baleToken: Boolean(env.BALE_BOT_TOKEN), adminPassword: Boolean(env.ADMIN_PASSWORD), queue: Boolean(env.QUEUE) },
        revision: env.DEPLOY_REVISION || null,
        automation: "minute-cron"
      }, 200, cors);
    }
    if (url.pathname.startsWith("/api/")) {
      if (!env.BALE_BOT_TOKEN || !env.ADMIN_PASSWORD) return json({ ok: false, error: "service_not_configured" }, 503, cors);
      if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401, cors);
    }

    try {
      if (url.pathname === "/api/send" && request.method === "POST") {
        const body = await readJson(request);
        const message = typeof body?.text === "string" ? body.text.trim() : "";
        if (!message || message.length > 4096) return json({ ok: false, error: "message_must_be_1_to_4096_characters" }, 400, cors);
        const result = await bale(env, "sendMessage", { chat_id: CHAT(env), text: message });
        return json({ ok: true, message: "پیام با موفقیت به کانال ارسال شد.", message_id: result?.message_id ?? null }, 200, cors);
      }

      if (url.pathname === "/api/send-photo" && request.method === "POST") {
        const form = await request.formData();
        const photo = form.get("photo");
        const caption = typeof form.get("caption") === "string" ? form.get("caption").trim() : "";
        if (!photo || typeof photo === "string" || typeof photo.arrayBuffer !== "function") return json({ ok: false, error: "photo_required" }, 400, cors);
        if (!["image/jpeg", "image/png", "image/webp"].includes(photo.type)) return json({ ok: false, error: "unsupported_image_type" }, 415, cors);
        if (photo.size > 10 * 1024 * 1024) return json({ ok: false, error: "photo_too_large_max_10mb" }, 413, cors);
        if (caption.length > 1024) return json({ ok: false, error: "caption_too_long_max_1024" }, 400, cors);
        const formOut = new FormData();
        formOut.append("chat_id", CHAT(env));
        formOut.append("photo", photo, photo.name || "product-image");
        if (caption) formOut.append("caption", caption);
        const response = await fetch("https://tapi.bale.ai/bot" + env.BALE_BOT_TOKEN + "/sendPhoto", { method: "POST", body: formOut });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result?.ok !== true) return json({ ok: false, error: "bale_api_rejected_photo" }, 502, cors);
        return json({ ok: true, message: "تصویر با موفقیت به کانال ارسال شد.", message_id: result?.result?.message_id ?? null }, 200, cors);
      }

      if (url.pathname === "/api/queue/add" && request.method === "POST") {
        if (!env.QUEUE) return json({ ok: false, error: "queue_storage_not_configured" }, 503, cors);
        const body = await readJson(request);
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        const photoUrl = typeof body?.photoUrl === "string" ? body.photoUrl.trim() : "";
        const scheduledAt = typeof body?.scheduledAt === "string" ? body.scheduledAt : "";
        const time = Date.parse(scheduledAt);
        if (!text && !photoUrl) return json({ ok: false, error: "text_or_photo_required" }, 400, cors);
        if (photoUrl && (!/^https:\/\//i.test(photoUrl) || photoUrl.length > 2000)) return json({ ok: false, error: "photo_url_must_be_https" }, 400, cors);
        if (photoUrl && text.length > 1024) return json({ ok: false, error: "caption_too_long_max_1024" }, 400, cors);
        if (!photoUrl && text.length > 4096) return json({ ok: false, error: "text_too_long_max_4096" }, 400, cors);
        if (!Number.isFinite(time) || time < Date.now() + 60000 || time > Date.now() + 30 * 86400000) return json({ ok: false, error: "schedule_must_be_1_minute_to_30_days_ahead" }, 400, cors);
        const id = crypto.randomUUID();
        const job = { text, photoUrl, scheduledAt: new Date(time).toISOString(), status: "queued", createdAt: new Date().toISOString(), attempts: 0 };
        await env.QUEUE.put(QUEUE_PREFIX + id, JSON.stringify(job));
        return json({ ok: true, job: { id, ...job } }, 201, cors);
      }

      if (url.pathname === "/api/queue/list" && request.method === "GET") {
        if (!env.QUEUE) return json({ ok: false, error: "queue_storage_not_configured" }, 503, cors);
        return json({ ok: true, jobs: await queueList(env) }, 200, cors);
      }

      if (url.pathname === "/api/queue/cancel" && request.method === "POST") {
        if (!env.QUEUE) return json({ ok: false, error: "queue_storage_not_configured" }, 503, cors);
        const body = await readJson(request);
        const id = typeof body?.id === "string" ? body.id : "";
        if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "invalid_job_id" }, 400, cors);
        await env.QUEUE.delete(QUEUE_PREFIX + id);
        return json({ ok: true, message: "زمان‌بندی حذف شد." }, 200, cors);
      }

      if (url.pathname === "/api/manage" && request.method === "POST") {
        const body = await readJson(request);
        const method = typeof body?.method === "string" ? body.method : "";
        if (!allowedManagementMethods.has(method)) return json({ ok: false, error: "management_method_not_allowed" }, 400, cors);
        const params = body?.params && typeof body.params === "object" ? { ...body.params } : {};
        if (method !== "getChat" && method !== "getChatAdministrators" && method !== "getChatMembersCount" && !("chat_id" in params)) params.chat_id = CHAT(env);
        if (!("chat_id" in params)) params.chat_id = CHAT(env);
        const result = await bale(env, method, params);
        return json({ ok: true, result }, 200, cors);
      }

      return json({ ok: false, error: "not_found" }, 404, cors);
    } catch (error) {
      return json({ ok: false, error: error?.message || "internal_error" }, error?.status || 502, cors);
    }
  },

  async scheduled(controller, env, ctx) {
    if (!env.QUEUE || !env.BALE_BOT_TOKEN) return;
    const page = await env.QUEUE.list({ prefix: QUEUE_PREFIX, limit: 1000 });
    const now = Date.now();
    for (const key of page.keys) {
      const job = await env.QUEUE.get(key.name, "json");
      if (!job) continue;
      // Recover jobs left in processing by an interrupted invocation.
      if (job.status === "processing") {
        const processingAt = Date.parse(job.processingAt || "");
        if (!Number.isFinite(processingAt) || now - processingAt > 5 * 60 * 1000) {
          job.status = "queued";
          delete job.processingAt;
          await env.QUEUE.put(key.name, JSON.stringify(job));
        } else {
          continue;
        }
      }
      if (job.status !== "queued" || Date.parse(job.scheduledAt) > now) continue;
      job.status = "processing";
      job.processingAt = new Date().toISOString();
      await env.QUEUE.put(key.name, JSON.stringify(job));
      try {
        const sent = await sendQueued(env, job);
        await env.QUEUE.delete(key.name);
        await env.QUEUE.put("sent:" + key.name.slice(QUEUE_PREFIX.length), JSON.stringify({
          sentAt: new Date().toISOString(), messageId: sent?.message_id ?? null, scheduledAt: job.scheduledAt
        }), { expirationTtl: 30 * 86400 });
      } catch (error) {
        job.attempts = (job.attempts || 0) + 1;
        if (job.attempts >= 3) {
          job.status = "failed";
          job.lastError = String(error?.message || "send_failed").slice(0, 250);
          await env.QUEUE.put("failed:" + key.name.slice(QUEUE_PREFIX.length), JSON.stringify(job), { expirationTtl: 30 * 86400 });
          await env.QUEUE.delete(key.name);
        } else {
          job.status = "queued";
          job.scheduledAt = new Date(Date.now() + job.attempts * 5 * 60000).toISOString();
          job.lastError = String(error?.message || "send_failed").slice(0, 250);
          await env.QUEUE.put(key.name, JSON.stringify(job));
        }
      }
    }
  }
};

// deployment retrigger after recovery workflow fix
