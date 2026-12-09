import { readFileSync } from "node:fs";
import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { isMissingFunction, raisedError, raisedErrorFromText } from "./contractErrorOrigin";

// Raw answers of the testnet RPC for vault v3, recorded on 2026-12-09.
const fixtures = JSON.parse(
  readFileSync(new URL("./contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as {
  vault: string;
  nativeAsset: string;
  failures: Record<string, { error: string; events: string[] }>;
};

function failure(name: string): rpc.Api.SimulateTransactionErrorResponse {
  const raw = fixtures.failures[name];
  const parsed = rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    error: raw.error,
    events: raw.events,
  } as rpc.Api.RawSimulateTransactionResponse);
  if (!rpc.Api.isSimulationError(parsed)) throw new Error(`${name} is not a failure`);
  return parsed;
}

describe("raisedError", () => {
  it("names the vault for a deposit of zero", () => {
    expect(raisedError(failure("depositZero"))).toEqual({
      kind: "contract",
      contractId: fixtures.vault,
      code: 10,
    });
  });

  it("names the XLM contract for a deposit above the wallet balance, with the same code 10", () => {
    expect(raisedError(failure("depositAboveWalletBalance"))).toEqual({
      kind: "contract",
      contractId: fixtures.nativeAsset,
      code: 10,
    });
  });

  it("names the vault for a withdrawal above the position", () => {
    expect(raisedError(failure("withdrawAbovePosition"))).toEqual({
      kind: "contract",
      contractId: fixtures.vault,
      code: 12,
    });
  });

  it("names the vault for an exit in two assets before the stop", () => {
    expect(raisedError(failure("redeemInKindNotStopped"))).toEqual({
      kind: "contract",
      contractId: fixtures.vault,
      code: 47,
    });
  });

  it("gives the same answer from the events alone, as for a failed transaction", () => {
    for (const [name, contractId, code] of [
      ["depositZero", fixtures.vault, 10],
      ["depositAboveWalletBalance", fixtures.nativeAsset, 10],
      ["withdrawAbovePosition", fixtures.vault, 12],
    ] as const) {
      expect(raisedError({ events: failure(name).events })).toEqual({
        kind: "contract",
        contractId,
        code,
      });
    }
  });

  it("gives the code with no contract when the answer has no event", () => {
    expect(raisedError({ error: "HostError: Error(Contract, #12)", events: [] })).toEqual({
      kind: "contract",
      contractId: null,
      code: 12,
    });
  });

  it("does not take the contract of another code", () => {
    const { events } = failure("depositZero");
    expect(raisedError({ error: "HostError: Error(Contract, #42)", events })).toEqual({
      kind: "contract",
      contractId: null,
      code: 42,
    });
  });

  it("reads an error that is not a contract error", () => {
    const missing = raisedError(failure("missingFunction"));
    expect(missing).toEqual({ kind: "host", type: "WasmVm", code: "MissingValue" });
    expect(isMissingFunction(missing)).toBe(true);
    expect(raisedError({ events: failure("missingFunction").events })).toEqual(missing);
  });

  it("gives null when there is no error to read", () => {
    expect(raisedError({ events: [] })).toBeNull();
    expect(raisedError({ error: "request timed out" })).toBeNull();
    expect(raisedError({})).toBeNull();
  });
});

describe("raisedErrorFromText", () => {
  it("reads the first error of the text", () => {
    expect(
      raisedErrorFromText("HostError: Error(Contract, #10)\n\nEvent log (newest first):\n0: Error(Contract, #7)")
    ).toEqual({ kind: "contract", contractId: null, code: 10 });
    expect(raisedErrorFromText("HostError: Error(Budget, ExceededLimit)")).toEqual({
      kind: "host",
      type: "Budget",
      code: "ExceededLimit",
    });
    expect(raisedErrorFromText("something else")).toBeNull();
  });
});

describe("isMissingFunction", () => {
  it("is false for a contract error and for no error", () => {
    expect(isMissingFunction({ kind: "contract", contractId: null, code: 10 })).toBe(false);
    expect(isMissingFunction({ kind: "host", type: "Budget", code: "ExceededLimit" })).toBe(false);
    expect(isMissingFunction(null)).toBe(false);
  });
});
