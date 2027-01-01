import assert from "node:assert/strict";
import { beforeEach, afterEach, test } from "node:test";

const env = Object.freeze({
  SWITCHBOT_TOKEN: "synthetic-token",
  SWITCHBOT_SECRET: "synthetic-secret",
  MUSE_BEARER_TOKEN: "synthetic-bearer",
});
const auth = "Bearer synthetic-bearer";
const origin = "https://relay.invalid";
const base = "https://api.switch-bot.com/v1.1";
const data = { statusCode: 100, body: { deviceList: [{ deviceId: "mock-1_" }] } };
const fixedNonce = "00000000-0000-4000-8000-000000000001";
const fixedTimestamp = 1700000000123;
// Independently computed using Python hmac/hashlib over synthetic values.
const fixedSignature = "7geY6bxgUtBgt7Erz7z9h0JSDCatNjhZkFe3242Df6M=";

let calls;
let respond;
const blockedFetch = () => { throw new Error("unexpected external fetch"); };
globalThis.fetch = blockedFetch;
const { default: worker } = await import("../src/index.js");
beforeEach(() => {
  calls = [];
  respond = () => Response.json(data);
  globalThis.fetch = async (...args) => {
    calls.push(args);
    return respond(...args);
  };
});
afterEach(() => {
  globalThis.fetch = blockedFetch;
});

function request(path = "/devices", options = {}, bindings = env) {
  return worker.fetch(new Request(origin + path, {
    headers: { Authorization: auth }, ...options,
  }), bindings);
}

async function expectResponse(response, status, body) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  assert.deepEqual(await response.json(), body);
}

async function denied(path, status, error, options, bindings) {
  await expectResponse(await request(path, options, bindings), status, { error });
  assert.equal(calls.length, 0);
}

test("health is fixed and requires neither auth nor secrets", async () => {
  await expectResponse(await request("/healthz", { headers: {} }, {}), 200, { status: "ok" });
  assert.equal(calls.length, 0);
});

test("list uses a new exact GET request and the independent HMAC vector", async (t) => {
  t.mock.method(Date, "now", () => fixedTimestamp);
  t.mock.method(crypto, "randomUUID", () => fixedNonce);
  respond = () => Response.json({ ...data, message: "drop this" }, {
    status: 201,
    headers: { "X-Upstream-Private": "drop this", "Set-Cookie": "drop this" },
  });
  const result = await request("/devices", {
    headers: {
      Authorization: auth, Cookie: "synthetic-client-cookie",
      "X-Client": "synthetic-client-value", sign: "fake", nonce: "fake",
    },
  });
  assert.equal(result.headers.get("X-Upstream-Private"), null);
  assert.equal(result.headers.get("Set-Cookie"), null);
  await expectResponse(result, 201, data);
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, base + "/devices");
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, {
    Authorization: env.SWITCHBOT_TOKEN,
    sign: fixedSignature,
    t: String(fixedTimestamp),
    nonce: fixedNonce,
    "Content-Type": "application/json",
  });
  assert.ok(!JSON.stringify(init.headers).includes(env.MUSE_BEARER_TOKEN));
  assert.ok(!JSON.stringify(init.headers).includes(env.SWITCHBOT_SECRET));
});

test("status endpoint accepts safe IDs and generates fresh signed requests", async () => {
  for (const id of ["a", "mock-1_", "A".repeat(128)]) {
    await expectResponse(await request(`/devices/${id}/status`), 200, data);
  }
  assert.equal(calls.length, 3);
  const ids = ["a", "mock-1_", "A".repeat(128)];
  const nonces = new Set();
  for (const [index, [url, init]] of calls.entries()) {
    assert.equal(url, base + `/devices/${ids[index]}/status`);
    assert.match(init.headers.t, /^\d{13}$/);
    assert.match(init.headers.nonce, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    assert.match(init.headers.sign, /^[A-Za-z0-9+/]{43}=$/);
    nonces.add(init.headers.nonce);
  }
  assert.equal(nonces.size, 3);
});

for (const [name, headers] of [
  ["absent", {}],
  ["wrong", { Authorization: "Bearer synthetic-wrong" }],
  ["wrong scheme", { Authorization: "Basic synthetic-bearer" }],
  ["empty", { Authorization: "Bearer" }],
  ["multiple spaces", { Authorization: "Bearer  synthetic-bearer" }],
  ["tab", { Authorization: "Bearer\tsynthetic-bearer" }],
  ["extra field", { Authorization: auth + " extra" }],
  ["duplicate", [["Authorization", auth], ["Authorization", auth]]],
  ["duplicate casing", [["Authorization", auth], ["authorization", "Bearer other"]]],
  ["comma", { Authorization: auth + ",Bearer other" }],
]) {
  test(`rejects ${name} Authorization`, () => denied("/devices", 401, "unauthorized", { headers }));
}

for (const name of Object.keys(env)) {
  for (const value of [undefined, "", " \t "]) {
    const label = value === undefined ? "missing" : value === "" ? "empty" : "blank";
    test(`rejects ${label} ${name}`, () =>
      denied("/devices", 503, "unavailable", {}, { ...env, [name]: value }));
  }
}
test("rejects malformed configured Bearer", () =>
  denied("/devices", 503, "unavailable", {}, { ...env, MUSE_BEARER_TOKEN: "token token" }));

for (const [method, path] of [
  ["HEAD", "/healthz"], ["POST", "/devices"], ["PUT", "/devices"],
  ["DELETE", "/devices"], ["PATCH", "/devices/x/status"], ["OPTIONS", "/devices"],
  ["POST", "/devices/x/commands"], ["POST", "/scenes/x/execute"],
]) {
  test(`rejects ${method} ${path}`, () =>
    denied(path, 405, "method_not_allowed", { method }));
}

for (const path of [
  "/", "/devices/", "/Devices", "/scenes", "/devices/x/commands",
  "/devices//status", "/devices/x/status/", "/devices/a/b/status", "/devices/a.b/status",
  "/devices/%61/status", "/devices/%2F/status", "/devices/%5C/status", "/devices/%2e%2e/status",
  "/devices/../status", "/devices/a%2eb/status", "/devices/ä/status",
  "/devices/x;params/status", "/devices/@x/status", "/devices/x%00/status",
  "/devices/" + "a".repeat(129) + "/status",
]) {
  test(`rejects unsupported path ${path}`, () => denied(path, 404, "not_found"));
}
for (const path of ["/devices?x=1", "/devices?", "/devices/x/status?x=1", "/healthz?x=1"]) {
  test(`rejects query ${path}`, () => denied(path, 400, "invalid_url"));
}
test("normalizes URL path before matching, never uses original URL as destination", async () => {
  await expectResponse(await request("/not-allowed/../devices"), 200, data);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], base + "/devices");
});

test("preserves application-level failure under HTTP 200", async () => {
  const error = { statusCode: 152, body: {} };
  respond = () => Response.json({ ...error, message: "private synthetic message" });
  await expectResponse(await request(), 200, error);
  assert.equal(calls.length, 1);
});

for (const [name, fake] of [
  ["redirect response", () => new Response("synthetic-private", { status: 302, headers: { Location: "https://redirect.invalid" } })],
  ["redirect rejection", () => { throw new Error("synthetic redirect error"); }],
  ["unauthorized upstream", () => new Response("synthetic-private", { status: 401 })],
  ["rate limit", () => new Response("synthetic-private", { status: 429 })],
  ["server error", () => new Response("synthetic-private", { status: 500 })],
  ["invalid JSON", () => new Response("synthetic-private")],
  ["malformed envelope", () => Response.json({ statusCode: "100", body: {} })],
  ["missing body", () => Response.json({ statusCode: 100 })],
  ["null JSON", () => Response.json(null)],
  ["network exception", () => { throw new Error("synthetic-private"); }],
]) {
  test(`safe upstream failure: ${name}`, async () => {
    respond = fake;
    await expectResponse(await request(), 502, { error: "upstream_error" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].redirect, "error");
  });
}

test("signature failure is safe and never fetches", async (t) => {
  t.mock.method(crypto.subtle, "sign", () => { throw new Error("synthetic-private"); });
  await expectResponse(await request(), 502, { error: "upstream_error" });
  assert.equal(calls.length, 0);
});

test("timeout signal covers upstream response body and is not retried", async (t) => {
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 5_000);
    return timeout(20);
  });
  let signal;
  respond = (url, init) => {
    signal = init.signal;
    return {
      ok: true, status: 200,
      json: () => new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    };
  };
  // The runtime's timeout is unref'ed; keep the test process alive until it fires.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await expectResponse(await request(), 502, { error: "upstream_error" });
    assert.equal(signal.aborted, true);
    assert.equal(calls.length, 1);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("errors never emit credentials or upstream details to logs", async (t) => {
  const spies = ["log", "warn", "error", "info", "debug"].map((method) =>
    t.mock.method(console, method, () => {}));
  respond = () => { throw new Error(Object.values(env).join(" ")); };
  await expectResponse(await request(), 502, { error: "upstream_error" });
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
});
