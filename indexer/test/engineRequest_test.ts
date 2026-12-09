import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EngineError, askEngine, type StrategyRequest } from "../src/engine.js";

const TOKEN = "test-only-token-0123456789abcdefgh";
const REQUEST: StrategyRequest = {
  price_risky: 0.12,
  price_safe: 1,
  nav: 0.00012,
  max_nav: 0.00013,
  risky_amount: 0.0007,
  safe_amount: 0.00003,
  initial_capital: 0.00013,
};
const ANSWER = { percentageAsset1: 71, percentageAsset2: 29 };

interface Call {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(respond: () => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    });
    return respond();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function engineError(run: Promise<unknown>): Promise<EngineError> {
  try {
    await run;
  } catch (e) {
    assert.ok(e instanceof EngineError, `expected an EngineError, got ${String(e)}`);
    return e;
  }
  assert.fail("the call did not fail");
}

describe("askEngine", () => {
  test("with a token, the request has the bearer header", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(ANSWER));
    const answer = await askEngine({ url: "https://engine.example.invalid", token: TOKEN, timeoutMs: 1000 }, REQUEST, fetchImpl);
    assert.deepEqual(answer, ANSWER);
    assert.deepEqual(calls, [
      {
        url: "https://engine.example.invalid/strategy/stellar",
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: REQUEST,
      },
    ]);
  });

  test("with no token, the request is the request of before", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(ANSWER));
    await askEngine({ url: "http://localhost:8000", token: "", timeoutMs: 1000 }, REQUEST, fetchImpl);
    assert.deepEqual(calls, [
      {
        url: "http://localhost:8000/strategy/stellar",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: REQUEST,
      },
    ]);
  });

  test("a refusal of the engine is an error with a short reason", async () => {
    const { fetchImpl } = fakeFetch(() => json({ status: "error", message: "Unauthorized" }, 401));
    const error = await engineError(askEngine({ url: "http://localhost:8000", token: TOKEN, timeoutMs: 1000 }, REQUEST, fetchImpl));
    assert.equal(error.reason, "HTTP 401");
    assert.equal(error.message, "HTTP 401: Unauthorized");
  });

  test("an answer that is not JSON is an error", async () => {
    const gateway = fakeFetch(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
    const down = await engineError(askEngine({ url: "http://localhost:8000", token: "", timeoutMs: 1000 }, REQUEST, gateway.fetchImpl));
    assert.equal(down.reason, "HTTP 502");
    assert.equal(down.message, "HTTP 502");

    const page = fakeFetch(() => new Response("ok", { status: 200 }));
    const notJson = await engineError(askEngine({ url: "http://localhost:8000", token: "", timeoutMs: 1000 }, REQUEST, page.fetchImpl));
    assert.equal(notJson.reason, "the answer is not JSON");
  });

  test("an error body with status 200 is an error, as before", async () => {
    const { fetchImpl } = fakeFetch(() => json({ status: "error", message: "Portfolio is empty" }));
    const error = await engineError(askEngine({ url: "http://localhost:8000", token: "", timeoutMs: 1000 }, REQUEST, fetchImpl));
    assert.equal(error.reason, "the engine reported an error");
    assert.equal(error.message, "the engine reported an error: Portfolio is empty");
  });

  test("an engine that does not answer is an error", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const error = await engineError(askEngine({ url: "http://localhost:8000", token: "", timeoutMs: 1000 }, REQUEST, fetchImpl));
    assert.equal(error.reason, "no answer");
    assert.equal(error.message, "no answer: fetch failed");
  });

  test("no error text holds the token", async () => {
    const thrown = fakeFetch(() => {
      throw new TypeError(`Invalid header value "Bearer ${TOKEN}"`);
    });
    const first = await engineError(askEngine({ url: "http://localhost:8000", token: TOKEN, timeoutMs: 1000 }, REQUEST, thrown.fetchImpl));
    const echoed = fakeFetch(() => json({ status: "error", message: `bad token ${TOKEN}` }, 403));
    const second = await engineError(askEngine({ url: "http://localhost:8000", token: TOKEN, timeoutMs: 1000 }, REQUEST, echoed.fetchImpl));
    for (const error of [first, second]) {
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.reason.includes(TOKEN));
      assert.ok(error.message.includes("[token]"));
    }
  });
});
