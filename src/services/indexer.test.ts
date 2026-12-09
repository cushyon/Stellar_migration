import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchGovernanceEvents,
  fetchStrategyEvents,
  fetchStrategyRuns,
  fetchVaultStats,
  indexerReachable,
  subscribeIndexerReachable,
} from "./indexer";

vi.mock("@/config/networkConfig", () => ({
  getNetworkConfig: () => ({ indexerUrl: "https://indexer.invalid" }),
}));

const answer = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("indexer reachability", () => {
  it("is unknown before the first request", () => {
    expect(indexerReachable()).toBeNull();
  });

  it("is down on a network failure and on a 5xx answer, up on any other answer", async () => {
    const changes: (boolean | null)[] = [];
    const stop = subscribeIndexerReachable(() => changes.push(indexerReachable()));

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await fetchStrategyRuns("C1")).toEqual([]);
    expect(indexerReachable()).toBe(false);

    vi.stubGlobal("fetch", answer(404));
    expect(await fetchVaultStats("C1")).toBeNull();
    expect(indexerReachable()).toBe(true);

    vi.stubGlobal("fetch", answer(503));
    expect(await fetchStrategyRuns("C1")).toEqual([]);
    expect(indexerReachable()).toBe(false);

    vi.stubGlobal("fetch", answer(200, []));
    expect(await fetchStrategyRuns("C1")).toEqual([]);
    expect(indexerReachable()).toBe(true);

    stop();
    // One call for each change, none for an answer that keeps the state.
    expect(changes).toEqual([false, true, false, true]);
  });
});

describe("event routes", () => {
  it("asks for one page, and for the page older than an id", async () => {
    const fetch = answer(200, []);
    vi.stubGlobal("fetch", fetch);
    await fetchStrategyEvents("C1", 10);
    await fetchGovernanceEvents("C1", 20, "0000026455291105280-0000000001");
    const urls = fetch.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls).toEqual([
      "https://indexer.invalid/vaults/C1/strategy-events?limit=10",
      "https://indexer.invalid/vaults/C1/governance-events?limit=20&before=0000026455291105280-0000000001",
    ]);
  });

  it("gives the status of a route that does not exist yet, so that the page can fall back", async () => {
    vi.stubGlobal("fetch", answer(404, { code: "not_found", error: "We could not find what you asked for." }));
    expect(await fetchStrategyEvents("C1", 10)).toEqual({ ok: false, status: 404, code: "not_found" });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await fetchGovernanceEvents("C1", 20)).toEqual({ ok: false, status: null, code: null });
  });
});
