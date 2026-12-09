import { describe, expect, it } from "vitest";
import type { EpochRead, Read, VaultStateRead } from "@/services/vaultReads";
import { vaultUiState, type VaultUiInput } from "./vaultUiState";

const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const OTHER = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const ok = <T,>(value: T): Read<T> => ({ ok: true, value });
const down: Read<never> = { ok: false, failure: { kind: "unavailable" } };
const missing: Read<never> = { ok: false, failure: { kind: "missing" } };
const refused = (code: number, contractId = VAULT): Read<never> => ({
  ok: false,
  failure: { kind: "refused", error: { kind: "contract", contractId, code } },
});
const big = (n: number) => BigInt(n);

const liveEpoch: EpochRead = { initial: big(100), hwm: big(100), floor: big(60), active: true, stoppedAt: null };

function state(over: Partial<VaultStateRead> = {}): VaultStateRead {
  return {
    paused: ok(false),
    strategyStopped: ok(false),
    epoch: ok(liveEpoch),
    totalAssets: ok(big(1000)),
    totalSupply: ok(big(1000)),
    config: down,
    assetHeld: ok(big(700)),
    depositCap: missing,
    shareValueSafe: down,
    ...over,
  };
}

function ui(over: Partial<VaultUiInput> = {}) {
  return vaultUiState({ vaultId: VAULT, state: state(), maxDeposit: ok(big(500)), indexerReachable: true, ...over });
}

describe("vaultUiState", () => {
  it("shows no notice and opens every action on a live vault (v3: no cap read)", () => {
    expect(ui()).toEqual({ notices: [], deposit: "open", withdraw: "open", inKind: "open", depositReasonShown: false });
  });

  it("knows nothing before the first reads", () => {
    expect(ui({ state: null, maxDeposit: null, indexerReachable: null })).toEqual({
      notices: [],
      deposit: "unknown",
      withdraw: "unknown",
      inKind: "unknown",
      depositReasonShown: false,
    });
  });

  it("closes deposits and both exits when the value read fails on the price", () => {
    for (const code of [40, 41, 42]) {
      const result = ui({ state: state({ totalAssets: refused(code), strategyStopped: refused(code) }), maxDeposit: refused(code) });
      expect(result).toMatchObject({ notices: ["priceFeedAll"], deposit: "closed", withdraw: "closed", inKind: "closed" });
    }
  });

  it("does not take an error of another contract, or a network failure, for a price failure", () => {
    expect(ui({ state: state({ totalAssets: refused(40, OTHER) }) }).notices).toEqual([]);
    expect(ui({ state: state({ totalAssets: down }) }).notices).toEqual([]);
  });

  it("closes deposits only when the price fails for deposits and the value reads pass", () => {
    const result = ui({ state: state({ strategyStopped: refused(51) }) });
    expect(result).toMatchObject({ notices: ["priceFeedDeposits"], deposit: "closed", withdraw: "open", inKind: "open" });
    expect(ui({ maxDeposit: refused(42) }).notices).toEqual(["priceFeedDeposits"]);
  });

  it("names a recorded stop and a live stop, and keeps both exits open", () => {
    const recorded = ui({ state: state({ epoch: ok({ ...liveEpoch, stoppedAt: big(1_790_000_000) }) }), maxDeposit: ok(big(0)) });
    expect(recorded).toMatchObject({ notices: ["stopped"], deposit: "closed", withdraw: "open", inKind: "open" });
    const live = ui({ state: state({ strategyStopped: ok(true) }) });
    expect(live).toMatchObject({ notices: ["stopped"], deposit: "closed", withdraw: "open" });
  });

  it("closes deposits during a pause and keeps the exits open", () => {
    expect(ui({ state: state({ paused: ok(true) }), maxDeposit: ok(big(0)) })).toMatchObject({
      notices: ["paused"],
      deposit: "closed",
      withdraw: "open",
      inKind: "open",
      depositReasonShown: true,
    });
  });

  it("keeps deposits open with no epoch, as the contract does", () => {
    const result = ui({ state: state({ epoch: ok({ ...liveEpoch, active: false }) }) });
    expect(result).toMatchObject({ notices: ["noEpoch"], deposit: "open", withdraw: "open" });
  });

  it("does not name 'no epoch' after a stop", () => {
    const stopped = state({ epoch: ok({ ...liveEpoch, active: false, stoppedAt: big(5) }) });
    expect(ui({ state: stopped }).notices).toEqual(["stopped"]);
  });

  it("tells a cap of 0 from a full cap (v4)", () => {
    expect(ui({ state: state({ depositCap: ok(big(0)) }), maxDeposit: ok(big(0)) })).toMatchObject({
      notices: ["depositsClosedByTeam"],
      deposit: "closed",
    });
    expect(ui({ state: state({ depositCap: ok(big(1000)) }), maxDeposit: ok(big(0)) })).toMatchObject({
      notices: ["capFull"],
      deposit: "closed",
    });
    expect(ui({ state: state({ depositCap: ok(big(5000)) }) })).toMatchObject({ notices: [], deposit: "open" });
  });

  it("closes deposits with no notice when max_deposit is 0 for another reason", () => {
    expect(ui({ maxDeposit: ok(big(0)) })).toMatchObject({ notices: [], deposit: "closed", depositReasonShown: false });
  });

  it("names the indexer only when it is down, after the other notices", () => {
    expect(ui({ indexerReachable: false }).notices).toEqual(["indexerDown"]);
    expect(ui({ indexerReachable: null }).notices).toEqual([]);
    const both = ui({ state: state({ paused: ok(true) }), indexerReachable: false });
    expect(both).toMatchObject({ notices: ["paused", "indexerDown"], deposit: "closed", withdraw: "open" });
  });

  it("orders several notices from the most important", () => {
    const many = state({
      totalAssets: refused(41),
      strategyStopped: ok(true),
      paused: ok(true),
      depositCap: ok(big(0)),
    });
    expect(ui({ state: many, indexerReachable: false }).notices).toEqual([
      "priceFeedAll",
      "stopped",
      "paused",
      "depositsClosedByTeam",
      "indexerDown",
    ]);
  });
});
