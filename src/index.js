import { createHash, timingSafeEqual } from "node:crypto";

const BASE_URL = "https://api.switch-bot.com/v1.1";
const TIMEOUT_MS = 5_000;
const BEARER_TOKEN = /^[A-Za-z0-9._~+\/-]+=*$/;
const DEVICE_STATUS = /^\/devices\/([A-Za-z0-9_-]{1,128})\/status$/;
const encoder = new TextEncoder();

function json(body, status) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function error(status, message) {
  return json({ error: message }, status);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function authorized(header, expected) {
  // Headers may combine duplicate Authorization fields with a comma.
  // Requiring one token rejects that ambiguity before any upstream call.
  const match = /^Bearer ([^ ]+)$/i.exec(header ?? "");
  if (!match || !BEARER_TOKEN.test(match[1])) return false;
  const digest = (value) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(match[1]), digest(expected));
}

async function sign(token, secret, t, nonce) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(token + t + nonce));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET") return error(405, "method_not_allowed");

    const url = new URL(request.url);
    // Include empty query markers, which URL.search alone cannot distinguish.
    if (url.href.includes("?") || url.href.includes("#")) return error(400, "invalid_url");

    if (url.pathname === "/healthz") return json({ status: "ok" }, 200);
    const match = DEVICE_STATUS.exec(url.pathname);
    const path = url.pathname === "/devices" ? "/devices" :
      match ? `/devices/${match[1]}/status` : null;
    if (path === null) return error(404, "not_found");

    const { SWITCHBOT_TOKEN: token, SWITCHBOT_SECRET: secret, MUSE_BEARER_TOKEN: bearer } = env;
    if (![token, secret, bearer].every(nonEmpty) || !BEARER_TOKEN.test(bearer)) {
      return error(503, "unavailable");
    }

    try {
      if (!authorized(request.headers.get("Authorization"), bearer)) {
        return error(401, "unauthorized");
      }
      const t = String(Date.now());
      if (!/^\d{13}$/.test(t)) throw new Error("invalid_timestamp");
      const nonce = crypto.randomUUID();
      const signature = await sign(token, secret, t, nonce);
      // Construct a fresh request; never forward the client's headers or body.
      const upstream = await fetch(BASE_URL + path, {
        method: "GET",
        headers: {
          Authorization: token,
          sign: signature,
          t,
          nonce,
          "Content-Type": "application/json",
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!upstream.ok) return error(502, "upstream_error");
      const data = await upstream.json();
      if (!data || !Number.isInteger(data.statusCode) || !Object.hasOwn(data, "body")) {
        return error(502, "upstream_error");
      }
      // Preserve the SwitchBot application status; HTTP 2xx does not imply success.
      return json({ statusCode: data.statusCode, body: data.body }, upstream.status);
    } catch {
      // Do not include upstream responses, credentials, or exception text.
      return error(502, "upstream_error");
    }
  },
};
