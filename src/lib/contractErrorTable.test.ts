import { readFileSync } from "node:fs";
import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractErrorText, submissionErrorText } from "@/content/customerText";
import { raisedError } from "./contractErrorOrigin";
import {
  CONTRACT_ERRORS,
  errorOrigin,
  findErrorRow,
  keeperRunResult,
  submissionRefusalText,
  uniqueErrorRow,
  vaultCallErrorText,
  type KnownContracts,
} from "./contractErrorTable";

// Raw answers of the testnet RPC for vault v3, recorded on 2026-12-09.
const fixtures = JSON.parse(
  readFileSync(new URL("./contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as { vault: string; nativeAsset: string; failures: Record<string, { error: string; events: string[] }> };

const known: KnownContracts = { vault: fixtures.vault, baseAsset: fixtures.nativeAsset, baseSymbol: "XLM" };
const SAFE_ASSET = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

function recorded(name: string) {
  const raw = fixtures.failures[name];
  const parsed = rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    error: raw.error,
    events: raw.events,
  } as rpc.Api.RawSimulateTransactionResponse);
  if (!rpc.Api.isSimulationError(parsed)) throw new Error(`${name} is not a failure`);
  return raisedError(parsed);
}

/** Name and code of each variant of the vault error enum in the Rust source of this repo. */
function vaultErrorsInSource(): { name: string; code: number }[] {
  const source = readFileSync(
    new URL("../../contracts/strategy-vault/src/errors.rs", import.meta.url),
    "utf8"
  );
  const start = source.indexOf("pub enum VaultError");
  const body = source.slice(start, source.indexOf("}", start));
  return [...body.matchAll(/^\s*(\w+)\s*=\s*(\d+)\s*,/gm)].map((match) => ({
    name: match[1],
    code: Number(match[2]),
  }));
}

const vaultError = (code: number) => ({ kind: "contract" as const, contractId: fixtures.vault, code });
const xlmError = (code: number) => ({ kind: "contract" as const, contractId: fixtures.nativeAsset, code });
const deposit = { action: "deposit" as const, symbol: "XLM" };
const withdraw = { action: "withdraw" as const, symbol: "XLM", available: "0.0996004" };

describe("the table", () => {
  it("has a row with the same name for each code of the vault errors.rs", () => {
    const source = vaultErrorsInSource();
    expect(source.length).toBeGreaterThan(25);
    for (const { name, code } of source) {
      expect(findErrorRow("vault", code)?.name, `vault code ${code}`).toBe(name);
    }
  });

  it("has the vault codes that came after v3 and the codes that plan Appendix A2 adds", () => {
    for (const code of [32, 33, 34, 35, 36, 48, 49, 50, 51]) {
      expect(findErrorRow("vault", code)?.v4, `vault code ${code}`).toBe(true);
    }
  });

  it("has the pause codes, the asset codes, the adapter codes and the venue codes", () => {
    expect(findErrorRow("vault", 1000)?.name).toBe("EnforcedPause");
    expect(findErrorRow("vault", 1001)?.name).toBe("ExpectedPause");
    for (let code = 2; code <= 15; code += 1) expect(findErrorRow("asset", code)).toBeDefined();
    for (const code of [7001, 7002, 7003, 7004]) expect(findErrorRow("adapter", code)).toBeDefined();
    expect(findErrorRow("soroswap", 205)?.name).toBe("PairDoesNotExist");
    expect(findErrorRow("aquarius", 206)?.name).toBe("SwapKilled");
  });

  it("has one row for each pair of origin and code", () => {
    const keys = CONTRACT_ERRORS.map((row) => `${row.origin}:${row.code}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("gives no row by code alone where two contracts use the same code", () => {
    for (let code = 10; code <= 15; code += 1) expect(uniqueErrorRow(code)).toBeUndefined();
    expect(uniqueErrorRow(23)?.origin).toBe("vault");
    expect(uniqueErrorRow(206)?.origin).toBe("aquarius");
  });
});

describe("errorOrigin", () => {
  it("names the vault and the XLM contract, and no other contract", () => {
    expect(errorOrigin(fixtures.vault, known)).toBe("vault");
    expect(errorOrigin(fixtures.nativeAsset, known)).toBe("asset");
    expect(errorOrigin(SAFE_ASSET, known)).toBeNull();
    expect(errorOrigin(null, known)).toBeNull();
  });
});

describe("vaultCallErrorText", () => {
  it("tells the two errors with the code 10 apart by the contract that raised them", () => {
    expect(vaultCallErrorText(recorded("depositZero"), "simulation", known, deposit)).toBe(
      contractErrorText.invalidAmount
    );
    expect(vaultCallErrorText(recorded("depositAboveWalletBalance"), "simulation", known, deposit)).toBe(
      contractErrorText.walletShortOfXlm
    );
  });

  it("gives the vault text for a withdrawal above the position", () => {
    expect(vaultCallErrorText(recorded("withdrawAbovePosition"), "simulation", known, withdraw)).toBe(
      "This is more than your position holds. Please lower the amount."
    );
  });

  it("gives the limit of the page when the vault holds too little XLM", () => {
    expect(vaultCallErrorText(xlmError(10), "simulation", known, withdraw)).toBe(
      "The vault does not hold enough XLM to pay this amount right now. You can withdraw 0.0996004 XLM or less."
    );
    expect(vaultCallErrorText(xlmError(10), "simulation", known, { ...withdraw, available: null })).toBe(
      "The vault does not hold enough XLM to pay this amount right now."
    );
  });

  it("gives the price feed text for the codes 40, 41 and 42 of the vault", () => {
    for (const code of [40, 41, 42]) {
      expect(vaultCallErrorText(vaultError(code), "simulation", known, deposit)).toBe(contractErrorText.priceFeed);
      expect(vaultCallErrorText(vaultError(code), "simulation", known, withdraw)).toBe(contractErrorText.priceFeed);
    }
  });

  it("gives the deposit texts only for a deposit", () => {
    expect(vaultCallErrorText(vaultError(1000), "simulation", known, deposit)).toBe(contractErrorText.paused);
    expect(vaultCallErrorText(vaultError(44), "simulation", known, deposit)).toBe(contractErrorText.floorReached);
    expect(vaultCallErrorText(vaultError(51), "simulation", known, deposit)).toBe(contractErrorText.noPriceHistory);
    expect(vaultCallErrorText(vaultError(1000), "simulation", known, withdraw)).toContain("(vault error 1000)");
    expect(vaultCallErrorText(vaultError(44), "simulation", known, withdraw)).toContain("(vault error 44)");
  });

  it("names the origin and the code of an error with no customer text", () => {
    expect(vaultCallErrorText(recorded("redeemInKindNotStopped"), "simulation", known, withdraw)).toBe(
      "The network refused this request and we could not identify the reason (vault error 47). Nothing was sent. Please try again."
    );
    expect(vaultCallErrorText(recorded("missingFunction"), "simulation", known, deposit)).toContain(
      "(WasmVm error MissingValue)"
    );
    const safeAssetError = { kind: "contract" as const, contractId: SAFE_ASSET, code: 5 };
    expect(vaultCallErrorText(safeAssetError, "simulation", known, withdraw)).toContain(
      "(contract CB3T...OV2F error 5)"
    );
    expect(vaultCallErrorText(xlmError(9), "simulation", known, withdraw)).toContain("(XLM contract error 9)");
  });

  it("does not guess the meaning of a code when the contract is not known", () => {
    const noContract = { kind: "contract" as const, contractId: null, code: 12 };
    expect(vaultCallErrorText(noContract, "simulation", known, withdraw)).toContain("(contract error 12)");
  });

  it("says that the fee was charged for a transaction in a ledger", () => {
    expect(vaultCallErrorText(vaultError(1000), "ledger", known, deposit)).toBe(
      `${contractErrorText.paused} The network fee for this attempt was still charged.`
    );
    expect(vaultCallErrorText(vaultError(30), "ledger", known, deposit)).toBe(
      "The network did not apply this transaction and we could not identify the reason (vault error 30). Only the network fee was charged."
    );
    expect(vaultCallErrorText(null, "ledger", known, deposit)).toBe(
      "The network did not apply this transaction and we could not identify the reason. Only the network fee was charged."
    );
  });

  it("gives the room under the deposit limit for the v4 code 49", () => {
    expect(vaultCallErrorText(vaultError(49), "simulation", known, { ...deposit, roomLeft: "250.00" })).toBe(
      "This deposit would take the vault over its limit. You can deposit up to 250.00 XLM right now."
    );
  });
});

describe("submissionRefusalText", () => {
  it("gives a text for each refusal at submission, with no raw status", () => {
    expect(submissionRefusalText("txBadSeq")).toBe(submissionErrorText.badSequence);
    expect(submissionRefusalText("txInsufficientFee")).toBe(submissionErrorText.feeTooLow);
    expect(submissionRefusalText("txInsufficientBalance")).toBe(submissionErrorText.walletShortOfFee);
    expect(submissionRefusalText("txTooLate")).toBe(submissionErrorText.expired);
    expect(submissionRefusalText("txMalformed")).toBe(
      "The network did not accept this transaction (txMalformed), so nothing changed and no fee was charged. Please try again."
    );
    expect(submissionRefusalText(null)).not.toContain("ERROR");
  });
});

describe("keeperRunResult", () => {
  it("gives a text to each status of the keeper, and never the word of the service", () => {
    expect(keeperRunResult("dry_run", null)).toBe("test run, nothing sent");
    expect(keeperRunResult("not_sent", null)).toBe("not sent, the network was busy");
    expect(keeperRunResult("expired", null)).toBe("expired before the network applied it");
    expect(keeperRunResult("held_for_review", null)).toBe("result not known");
    expect(keeperRunResult("constructor", null)).toBe("result not known");
  });

  it("gives the label of a vault code that no other contract uses", () => {
    expect(keeperRunResult("rejected", 23)).toBe("refused: too soon after the last trade");
    expect(keeperRunResult("rejected", 1000)).toBe("refused: vault is paused");
    expect(keeperRunResult("rejected", 51)).toBe("refused: not enough recent prices");
  });

  it("gives the label of the adapter and names the trading venue", () => {
    expect(keeperRunResult("rejected", 7003)).toBe("refused: asset not in the trading pool");
    expect(keeperRunResult("rejected", 206)).toBe("refused by the trading venue (error 206)");
    expect(keeperRunResult("rejected", 205)).toBe("refused by the trading venue (error 205)");
  });

  it("names only the origin and the code when the table has no label or two contracts share the code", () => {
    expect(keeperRunResult("rejected", 31)).toBe("refused: unknown reason (vault error 31)");
    expect(keeperRunResult("rejected", 10)).toBe("refused: unknown reason (error 10)");
    expect(keeperRunResult("rejected", 9999)).toBe("refused: unknown reason (error 9999)");
  });

  it("uses the row of the origin when the origin is known", () => {
    expect(keeperRunResult("rejected", 10, "asset")).toBe("refused: not enough balance for the trade");
  });

  it("gives the status alone with no code", () => {
    expect(keeperRunResult("submitted", null)).toBe("executed");
    expect(keeperRunResult("unknown", null)).toBe("sent, not confirmed");
  });
});
