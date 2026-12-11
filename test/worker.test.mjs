import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { reset_pool } from "../_build/js/release/build/core/core.js";
import { handleRequest } from "../src/worker.js";

const BASE_ENV = {
  LOCAL_PROXY_TOKEN: "local-secret-token",
  OPENROUTER_API_KEYS: "sk-or-v1-key0, sk-or-v1-key1, sk-or-v1-key2",
  MAX_RETRY_ATTEMPTS: "5",
  OPENROUTER_REFERER: "https://openrouter-gateway.local",
  OPENROUTER_TITLE: "OpenRouter Multi-Key Gateway",
};

function makeReq(path, options = {}) {
  const {
    method = "GET",
    token = BASE_ENV.LOCAL_PROXY_TOKEN,
    headers = {},
    body,
  } = options;

  const reqHeaders = new Headers(headers);
  if (token !== null && !reqHeaders.has("authorization")) {
    reqHeaders.set("authorization", `Bearer ${token}`);
  }

  return new Request(`https://gateway.example.com${path}`, {
    method,
    headers: reqHeaders,
    body,
  });
}

describe("OpenRouter Multi-Key Gateway Worker", () => {
  beforeEach(() => {
    reset_pool();
  });

  it("enforces fail-closed auth and non-empty OPENROUTER_API_KEYS", async () => {
    let fetchCalled = false;
    const fetchStub = async () => {
      fetchCalled = true;
      return new Response("ok");
    };

    const resMissingToken = await handleRequest(
      makeReq("/v1/models", { token: "anything" }),
      { ...BASE_ENV, LOCAL_PROXY_TOKEN: "" },
      { fetch: fetchStub },
    );
    assert.equal(resMissingToken.status, 500);

    const resNoAuth = await handleRequest(
      makeReq("/v1/models", { token: null }),
      BASE_ENV,
      { fetch: fetchStub },
    );
    assert.equal(resNoAuth.status, 401);

    const resWrongAuth = await handleRequest(
      makeReq("/v1/models", { token: "wrong-token" }),
      BASE_ENV,
      { fetch: fetchStub },
    );
    assert.equal(resWrongAuth.status, 401);

    const resNoKeys = await handleRequest(
      makeReq("/v1/models"),
      { ...BASE_ENV, OPENROUTER_API_KEYS: " ,  " },
      { fetch: fetchStub },
    );
    assert.equal(resNoKeys.status, 500);
    assert.equal(fetchCalled, false);
  });

  it("maps routes preserving query strings and blocks traversal / unknown paths", async () => {
    const seenUrls = [];
    const fetchStub = async (url) => {
      seenUrls.push(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const r1 = await handleRequest(
      makeReq("/v1/models?category=programming&limit=5"),
      BASE_ENV,
      { fetch: fetchStub },
    );
    assert.equal(r1.status, 200);

    const r2 = await handleRequest(
      makeReq("/api/v1/chat/completions?foo=bar", {
        method: "POST",
        body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
      }),
      BASE_ENV,
      { fetch: fetchStub },
    );
    assert.equal(r2.status, 200);

    assert.deepEqual(seenUrls, [
      "https://openrouter.ai/api/v1/models?category=programming&limit=5",
      "https://openrouter.ai/api/v1/chat/completions?foo=bar",
    ]);

    const rTraversal1 = await handleRequest(makeReq("/v1/models/..%2fsecret"), BASE_ENV, {
      fetch: fetchStub,
    });
    assert.equal(rTraversal1.status, 400);

    const rTraversal2 = await handleRequest(makeReq("/v1/models/%2e%2e%2fsecret"), BASE_ENV, {
      fetch: fetchStub,
    });
    assert.equal(rTraversal2.status, 400);

    const rNormalizedOutOfPrefix = await handleRequest(makeReq("/v1/%2e%2e/secret"), BASE_ENV, {
      fetch: fetchStub,
    });
    assert.equal(rNormalizedOutOfPrefix.status, 404);

    const rNotFound = await handleRequest(makeReq("/unknown"), BASE_ENV, {
      fetch: fetchStub,
    });
    assert.equal(rNotFound.status, 404);
  });

  it("sanitizes proxy/cookie headers, overwrites Authorization, and defaults Referer/Title", async () => {
    const capturedHeaders = [];
    const fetchStub = async (_url, init) => {
      capturedHeaders.push(new Headers(init.headers));
      return new Response("{}", { status: 200 });
    };

    await handleRequest(
      makeReq("/v1/models", {
        headers: {
          host: "gateway.example.com",
          cookie: "session=secret",
          "cf-connecting-ip": "1.2.3.4",
          "cf-ray": "abc",
          "x-forwarded-for": "1.2.3.4",
          "x-real-ip": "1.2.3.4",
          "x-custom": "keep-me",
        },
      }),
      BASE_ENV,
      { fetch: fetchStub },
    );

    const h1 = capturedHeaders[0];
    assert.equal(h1.get("host"), null);
    assert.equal(h1.get("cookie"), null);
    assert.equal(h1.get("cf-connecting-ip"), null);
    assert.equal(h1.get("cf-ray"), null);
    assert.equal(h1.get("x-forwarded-for"), null);
    assert.equal(h1.get("x-real-ip"), null);
    assert.equal(h1.get("x-custom"), "keep-me");
    assert.equal(h1.get("authorization"), "Bearer sk-or-v1-key0");
    assert.equal(h1.get("http-referer"), BASE_ENV.OPENROUTER_REFERER);
    assert.equal(h1.get("x-title"), BASE_ENV.OPENROUTER_TITLE);

    // Client-provided HTTP-Referer and X-Title are preserved
    await handleRequest(
      makeReq("/v1/models", {
        headers: {
          "http-referer": "https://client.app",
          "x-title": "Client App",
        },
      }),
      BASE_ENV,
      { fetch: fetchStub },
    );

    const h2 = capturedHeaders[1];
    assert.equal(h2.get("http-referer"), "https://client.app");
    assert.equal(h2.get("x-title"), "Client App");
  });

  it("rotates keys in Round-Robin order across consecutive requests", async () => {
    const usedAuth = [];
    const fetchStub = async (_url, init) => {
      usedAuth.push(new Headers(init.headers).get("authorization"));
      return new Response("ok", { status: 200 });
    };

    for (let i = 0; i < 4; i++) {
      const res = await handleRequest(makeReq("/v1/models"), BASE_ENV, {
        fetch: fetchStub,
        now: () => 10_000,
      });
      assert.equal(res.status, 200);
    }

    assert.deepEqual(usedAuth, [
      "Bearer sk-or-v1-key0",
      "Bearer sk-or-v1-key1",
      "Bearer sk-or-v1-key2",
      "Bearer sk-or-v1-key0",
    ]);
  });

  it("fails over on 401/402/429 (respecting Retry-After), replays POST body, and skips cooled keys", async () => {
    let now = 100_000;
    const logs = [];
    const calls = [];

    const fetchStub = async (_url, init) => {
      const auth = new Headers(init.headers).get("authorization");
      const bodyText = init.body ? new TextDecoder().decode(init.body) : "";
      calls.push({ auth, bodyText });

      if (auth === "Bearer sk-or-v1-key0") {
        return new Response("invalid", { status: 401 });
      }
      if (auth === "Bearer sk-or-v1-key1") {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "10" },
        });
      }
      return new Response(JSON.stringify({ id: "chatcmpl-1" }), { status: 200 });
    };

    const payload = JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }] });
    const res1 = await handleRequest(
      makeReq("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
      BASE_ENV,
      { fetch: fetchStub, now: () => now, logger: (m) => logs.push(JSON.parse(m)) },
    );

    assert.equal(res1.status, 200);
    assert.deepEqual(calls, [
      { auth: "Bearer sk-or-v1-key0", bodyText: payload },
      { auth: "Bearer sk-or-v1-key1", bodyText: payload },
      { auth: "Bearer sk-or-v1-key2", bodyText: payload },
    ]);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].keyIndex, 0);
    assert.equal(logs[0].status, 401);
    assert.equal(logs[1].keyIndex, 1);
    assert.equal(logs[1].retryAfterMs, 10_000);

    // Subsequent request during cooldown only hits key2
    calls.length = 0;
    const res2 = await handleRequest(makeReq("/v1/models"), BASE_ENV, {
      fetch: fetchStub,
      now: () => now + 5_000,
      logger: () => {},
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(calls, [{ auth: "Bearer sk-or-v1-key2", bodyText: "" }]);

    // After 10s, key1 recovers while key0 stays cooled for 24h
    calls.length = 0;
    const res3 = await handleRequest(makeReq("/v1/models"), BASE_ENV, {
      fetch: fetchStub,
      now: () => now + 10_000,
      logger: () => {},
    });
    assert.equal(res3.status, 200);
    // key1 returns 429 again and fails over to key2
    assert.equal(calls[0].auth, "Bearer sk-or-v1-key1");
    assert.equal(calls[1].auth, "Bearer sk-or-v1-key2");
  });

  it("passes through 400, 403, 404, 422 directly without retrying or cooling keys", async () => {
    for (const status of [400, 403, 404, 422]) {
      reset_pool();
      let attempts = 0;
      const fetchStub = async () => {
        attempts += 1;
        return new Response(`client error ${status}`, { status });
      };

      const res = await handleRequest(makeReq("/v1/chat/completions"), BASE_ENV, {
        fetch: fetchStub,
        now: () => 50_000,
      });
      assert.equal(res.status, status);
      assert.equal(attempts, 1);

      const statusRes = await handleRequest(makeReq("/_status"), BASE_ENV, {
        now: () => 50_000,
      });
      const statusJson = await statusRes.json();
      assert.equal(statusJson.available, 3);
    }
  });

  it("limits 5xx and network errors to 2 attempts per request (anti-avalanche) and recovers after 5s", async () => {
    const fourKeyEnv = {
      ...BASE_ENV,
      OPENROUTER_API_KEYS: "k0,k1,k2,k3",
    };

    // 502 scenario
    let attempts = 0;
    const res502 = await handleRequest(
      makeReq("/v1/chat/completions"),
      fourKeyEnv,
      {
        fetch: async () => {
          attempts += 1;
          return new Response("bad gateway", { status: 502 });
        },
        now: () => 10_000,
        logger: () => {},
      },
    );
    assert.equal(res502.status, 502);
    assert.equal(attempts, 2);

    // Keys 2 and 3 remain healthy!
    const statusMid = await (
      await handleRequest(makeReq("/_status"), fourKeyEnv, { now: () => 10_500 })
    ).json();
    assert.equal(statusMid.available, 2);
    assert.equal(statusMid.keys[0].status, "cooldown");
    assert.equal(statusMid.keys[1].status, "cooldown");
    assert.equal(statusMid.keys[2].status, "available");
    assert.equal(statusMid.keys[3].status, "available");

    // After 5s, keys 0 and 1 recover
    const statusRecovered = await (
      await handleRequest(makeReq("/_status"), fourKeyEnv, { now: () => 15_000 })
    ).json();
    assert.equal(statusRecovered.available, 4);

    // Network throw scenario -> caps at 2 attempts and returns 502
    reset_pool();
    let netAttempts = 0;
    const resNet = await handleRequest(makeReq("/v1/models"), fourKeyEnv, {
      fetch: async () => {
        netAttempts += 1;
        throw new Error("TLS reset");
      },
      now: () => 20_000,
      logger: () => {},
    });
    assert.equal(resNet.status, 502);
    assert.equal(netAttempts, 2);
  });

  it("streams SSE responses incrementally without adding custom debug headers", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("data: hello\n\n"));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    const res = await handleRequest(
      makeReq("/v1/chat/completions", { method: "POST", body: "{}" }),
      BASE_ENV,
      {
        fetch: async () =>
          new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          }),
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const reader = res.body.getReader();
    const chunks = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(new TextDecoder().decode(value));
    }
    assert.deepEqual(chunks, ["data: hello\n\n", "data: [DONE]\n\n"]);
  });

  it("returns 503 with Retry-After when all keys are already in cooldown", async () => {
    let now = 10_000;
    // Exhaust all 3 keys with 402
    await handleRequest(makeReq("/v1/models"), BASE_ENV, {
      fetch: async () => new Response("payment required", { status: 402 }),
      now: () => now,
      logger: () => {},
    });

    let upstreamCalls = 0;
    const res = await handleRequest(makeReq("/v1/models"), BASE_ENV, {
      fetch: async () => {
        upstreamCalls += 1;
        return new Response("ok");
      },
      now: () => now + 1_000,
    });

    assert.equal(res.status, 503);
    assert.equal(upstreamCalls, 0);
    assert.equal(res.headers.get("Retry-After"), "3599");
  });

  it("passes through last upstream response when retries are exhausted on >= 1 attempt", async () => {
    const res = await handleRequest(makeReq("/v1/models"), BASE_ENV, {
      fetch: async () =>
        new Response(JSON.stringify({ error: "too many requests" }), {
          status: 429,
          headers: { "content-type": "application/json", "Retry-After": "15" },
        }),
      now: () => 50_000,
      logger: () => {},
    });

    assert.equal(res.status, 429);
    const body = await res.json();
    assert.deepEqual(body, { error: "too many requests" });
  });

  it("protects GET /_status with auth, rejects POST with 405, and never leaks keys", async () => {
    const unauth = await handleRequest(makeReq("/_status", { token: "bad" }), BASE_ENV);
    assert.equal(unauth.status, 401);

    const wrongMethod = await handleRequest(
      makeReq("/_status", { method: "POST" }),
      BASE_ENV,
    );
    assert.equal(wrongMethod.status, 405);

    const ok = await handleRequest(makeReq("/_status"), BASE_ENV, { now: () => 1000 });
    assert.equal(ok.status, 200);
    const raw = await ok.text();
    assert.equal(raw.includes("sk-or-v1"), false);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.total, 3);
    assert.equal(parsed.available, 3);
  });
});
