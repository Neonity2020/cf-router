import {
  get_pool_status_json,
  init_pool,
  max_attempts_for,
  max_upstream_error_attempts,
  next_available_in_ms,
  on_network_error,
  on_upstream_response,
  pick_key,
  resolve_route,
} from "../_build/js/release/build/core/core.js";

const STRIPPED_HEADERS = new Set([
  "host",
  "cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "x-real-ip",
]);

/**
 * Parse comma-separated API keys, trimming whitespace and dropping empty items.
 */
export function parseKeys(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

/**
 * Parse HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 * Returns 0 if missing, invalid, or already in the past.
 */
export function parseRetryAfterMs(headerVal, nowMs) {
  if (typeof headerVal !== "string") {
    return 0;
  }
  const trimmed = headerVal.trim();
  if (trimmed === "") {
    return 0;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - nowMs;
    return delta > 0 ? delta : 0;
  }
  return 0;
}

/**
 * Sanitize inbound headers, inject upstream Bearer token, and fill OpenRouter metadata defaults.
 */
export function buildUpstreamHeaders(incomingHeaders, apiKey, env) {
  const headers = new Headers();
  for (const [name, value] of incomingHeaders.entries()) {
    const lower = name.toLowerCase();
    if (
      STRIPPED_HEADERS.has(lower) ||
      lower.startsWith("cf-") ||
      lower.startsWith("x-forwarded-")
    ) {
      continue;
    }
    headers.set(name, value);
  }
  headers.set("authorization", `Bearer ${apiKey}`);

  const defaultReferer = env?.OPENROUTER_REFERER;
  if (!headers.has("http-referer") && typeof defaultReferer === "string" && defaultReferer !== "") {
    headers.set("http-referer", defaultReferer);
  }

  const defaultTitle = env?.OPENROUTER_TITLE;
  if (!headers.has("x-title") && typeof defaultTitle === "string" && defaultTitle !== "") {
    headers.set("x-title", defaultTitle);
  }

  return headers;
}

/**
 * Build a non-cached JSON error response.
 */
function jsonError(status, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function cancelBodyQuietly(res) {
  if (res && res.body && typeof res.body.cancel === "function") {
    res.body.cancel().catch(() => {});
  }
}

/**
 * Main Worker request handler (supports dependency injection for unit/integration tests).
 */
export async function handleRequest(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const nowImpl = deps.now ?? Date.now;
  const logger = deps.logger ?? console.log;

  const url = new URL(request.url);
  const authHeader = request.headers.get("authorization") ?? "";
  const expectedToken = typeof env?.LOCAL_PROXY_TOKEN === "string" ? env.LOCAL_PROXY_TOKEN : "";

  const route = resolve_route(
    request.method.toUpperCase(),
    url.pathname,
    url.search,
    authHeader,
    expectedToken,
  );

  if (route === "ERR:500") {
    return jsonError(500, "Gateway misconfigured: LOCAL_PROXY_TOKEN is required");
  }
  if (route === "ERR:401") {
    return jsonError(401, "Unauthorized");
  }
  if (route === "ERR:400") {
    return jsonError(400, "Bad Request: unsafe path");
  }
  if (route === "ERR:405") {
    return jsonError(405, "Method Not Allowed");
  }
  if (route === "ERR:404") {
    return jsonError(404, "Not Found");
  }

  const keys = parseKeys(env?.OPENROUTER_API_KEYS);
  if (keys.length === 0) {
    return jsonError(500, "Gateway misconfigured: OPENROUTER_API_KEYS is empty");
  }

  init_pool(keys.length);

  if (route === "INTERNAL:STATUS") {
    return new Response(get_pool_status_json(nowImpl()), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  const method = request.method.toUpperCase();
  const bodyBuffer =
    method !== "GET" && method !== "HEAD" && request.body !== null
      ? await request.arrayBuffer()
      : undefined;

  const parsedMax = Number.parseInt(String(env?.MAX_RETRY_ATTEMPTS ?? ""), 10);
  const configuredMax = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 0;
  const maxAttempts = max_attempts_for(configuredMax);
  const maxUpstreamErrors = max_upstream_error_attempts();

  const tried = new Set();
  let attempts = 0;
  let upstreamErrors = 0;
  let lastResponse = null;
  let lastNetworkError = null;

  while (attempts < maxAttempts) {
    const idx = pick_key(nowImpl());
    if (idx === -1 || tried.has(idx)) {
      break;
    }

    attempts += 1;
    tried.add(idx);

    const headers = buildUpstreamHeaders(request.headers, keys[idx], env);
    const init = {
      method: request.method,
      headers,
    };
    if (bodyBuffer !== undefined) {
      init.body = bodyBuffer;
    }

    try {
      const res = await fetchImpl(route, init);
      const respNow = nowImpl();
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), respNow);
      const action = on_upstream_response(idx, res.status, retryAfterMs, respNow);

      if (action === 0) {
        cancelBodyQuietly(lastResponse);
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }

      logger(
        JSON.stringify({
          event: "key_cooldown",
          keyIndex: idx,
          status: res.status,
          attempt: attempts,
          retryAfterMs,
        }),
      );

      cancelBodyQuietly(lastResponse);
      lastResponse = res;
      lastNetworkError = null;

      if (action === 2) {
        upstreamErrors += 1;
        if (upstreamErrors >= maxUpstreamErrors) {
          break;
        }
      }
    } catch (err) {
      const errNow = nowImpl();
      on_network_error(idx, errNow);

      logger(
        JSON.stringify({
          event: "upstream_network_error",
          keyIndex: idx,
          attempt: attempts,
          message: err instanceof Error ? err.message : String(err),
        }),
      );

      cancelBodyQuietly(lastResponse);
      lastResponse = null;
      lastNetworkError = err;
      upstreamErrors += 1;
      if (upstreamErrors >= maxUpstreamErrors) {
        break;
      }
    }
  }

  if (attempts === 0) {
    const waitMs = next_available_in_ms(nowImpl());
    const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
    return jsonError(503, "All upstream API keys are currently in cooldown", {
      "Retry-After": String(retryAfterSec),
    });
  }

  if (lastResponse !== null) {
    return new Response(lastResponse.body, {
      status: lastResponse.status,
      statusText: lastResponse.statusText,
      headers: lastResponse.headers,
    });
  }

  const errDetail = lastNetworkError instanceof Error ? lastNetworkError.message : "Network error";
  return jsonError(502, `All upstream attempts failed due to network error: ${errDetail}`);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
