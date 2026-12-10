import { readFileSync } from "node:fs";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractErrorText, submissionErrorText, txStatusText, walletText } from "@/content/customerText";
import { notAppliedText, retryNoteText } from "@/lib/contractErrorTable";
import {
  operationCodes,
  sendVaultCall,
  transactionHash,
  type SendPhase,
  type SendRpc,
} from "./vaultTxSend";

const VALID_UNTIL = 1_900_000_000;
const SOURCE = Keypair.random().publicKey();

const fixtures = JSON.parse(
  readFileSync(new URL("../lib/contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as { nativeAsset: string; failures: Record<string, { events: string[] }> };

function signedTransaction(): Transaction {
  return new TransactionBuilder(new Account(SOURCE, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: SOURCE, asset: Asset.native(), amount: "1" }))
    .setTimebounds(0, VALID_UNTIL)
    .build();
}

type Step<T> = T | Error | "no answer";

/** A stand-in RPC that answers from a script. The last answer repeats. */
function scriptedRpc(sends: Step<object>[], gets: Step<object>[]) {
  const sent: Transaction[] = [];
  let getCalls = 0;
  const next = <T,>(list: Step<T>[], index: number): Promise<T> => {
    const step = list[Math.min(index, list.length - 1)];
    if (step === "no answer") return new Promise<T>(() => undefined);
    if (step instanceof Error) return Promise.reject(step);
    return Promise.resolve(step);
  };
  const server = {
    sendTransaction: (tx: Transaction) => {
      sent.push(tx);
      return next(sends, sent.length - 1);
    },
    getTransaction: () => next(gets, getCalls++),
  } as unknown as SendRpc;
  return { server, sent, getCount: () => getCalls };
}

const notFound = (closeTime: number) => ({
  status: rpc.Api.GetTransactionStatus.NOT_FOUND,
  latestLedgerCloseTime: closeTime,
});
const success = { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 7, latestLedgerCloseTime: VALID_UNTIL - 50 };

/** A clock that moves only when the loop waits. */
function fakeTime(startSeconds: number) {
  let ms = startSeconds * 1000;
  return {
    now: () => ms,
    sleep: async (wait: number) => {
      ms += wait;
    },
  };
}

async function run(server: SendRpc, startSeconds = VALID_UNTIL - 100) {
  const phases: SendPhase[] = [];
  const outcome = await sendVaultCall(signedTransaction(), SOURCE, {
    server,
    onPhase: (phase) => phases.push(phase),
    requestTimeoutMs: 5,
    pollMs: 2_000,
    graceSeconds: 30,
    ...fakeTime(startSeconds),
  });
  return { outcome, phases };
}

describe("sendVaultCall", () => {
  it("waits for the ledger after PENDING and returns the success", async () => {
    const { server } = scriptedRpc([{ status: "PENDING" }], [notFound(VALID_UNTIL - 90), success]);
    const { outcome, phases } = await run(server);
    expect(outcome.kind).toBe("success");
    expect(outcome.hash).toBe(transactionHash(signedTransaction()));
    expect(phases).toEqual(["sending", "confirming"]);
  });

  it("sends the same signed envelope again after TRY_AGAIN_LATER", async () => {
    const { server, sent } = scriptedRpc(
      [{ status: "TRY_AGAIN_LATER" }, { status: "PENDING" }],
      [notFound(VALID_UNTIL - 90), notFound(VALID_UNTIL - 88), success]
    );
    const { outcome, phases } = await run(server);
    expect(outcome.kind).toBe("success");
    expect(sent).toHaveLength(2);
    expect(sent[1].toXdr()).toBe(sent[0].toXdr());
    expect(phases).toEqual(["sending", "resending", "confirming"]);
  });

  it("waits for the ledger after DUPLICATE", async () => {
    const { server, sent } = scriptedRpc([{ status: "DUPLICATE" }], [notFound(VALID_UNTIL - 90), success]);
    expect((await run(server)).outcome.kind).toBe("success");
    expect(sent).toHaveLength(1);
  });

  it("gives the text of a refusal at submission, with no raw status", async () => {
    const badSeq = { status: "ERROR", errorResult: { result: { type: "txBadSeq" } } };
    await expect(run(scriptedRpc([badSeq], [success]).server)).rejects.toThrow(submissionErrorText.badSequence);
    const badAuth = { status: "ERROR", errorResult: { result: { type: "txBadAuth" } } };
    await expect(run(scriptedRpc([badAuth], [success]).server)).rejects.toThrow(
      walletText.unusableSignature(`${SOURCE.slice(0, 4)}...${SOURCE.slice(-4)}`)
    );
  });

  it("does not trust a refusal that comes after a send with no answer", async () => {
    // The first send went through, but its answer was lost. The second send gets "bad sequence".
    const badSeq = { status: "ERROR", errorResult: { result: { type: "txBadSeq" } } };
    const { server } = scriptedRpc(["no answer", badSeq], [notFound(VALID_UNTIL - 90), success]);
    const { outcome, phases } = await run(server);
    expect(outcome.kind).toBe("success");
    expect(phases).toContain("connectionLost");
  });

  it("says expired only when a ledger after the validity does not have the transaction", async () => {
    const { server } = scriptedRpc([{ status: "PENDING" }], [notFound(VALID_UNTIL - 10), notFound(VALID_UNTIL + 1)]);
    expect((await run(server)).outcome.kind).toBe("expired");
  });

  it("stops at the end of the validity with the result unknown when the RPC never answers", async () => {
    const { server, getCount } = scriptedRpc(["no answer"], ["no answer"]);
    const { outcome, phases } = await run(server, VALID_UNTIL - 100);
    expect(outcome.kind).toBe("unknown");
    expect(phases).toEqual(["sending", "connectionLost"]);
    // One round each 2 seconds, from 100 seconds before the validity to 30 seconds after it.
    expect(getCount()).toBe(67);
  });

  it("reads the close time that the RPC sends as a string", async () => {
    const { server } = scriptedRpc(
      [{ status: "PENDING" }],
      [notFound(VALID_UNTIL - 10), { ...notFound(0), latestLedgerCloseTime: String(VALID_UNTIL + 1) }]
    );
    expect((await run(server)).outcome.kind).toBe("expired");
  });

  it("does not say expired for a close time that is not a number", async () => {
    const { server } = scriptedRpc(
      [{ status: "PENDING" }],
      [{ ...notFound(0), latestLedgerCloseTime: "not a time" }]
    );
    expect((await run(server)).outcome.kind).toBe("unknown");
  });

  it("does not say expired while the RPC has no ledger after the validity", async () => {
    const { server } = scriptedRpc([{ status: "PENDING" }], [notFound(VALID_UNTIL - 5)]);
    expect((await run(server)).outcome.kind).toBe("unknown");
  });

  it("keeps the send going when one request fails", async () => {
    const { server } = scriptedRpc([new Error("socket hang up"), { status: "PENDING" }], [new Error("502"), success]);
    const { outcome, phases } = await run(server);
    expect(outcome.kind).toBe("success");
    expect(phases).toEqual(["sending", "connectionLost"]);
  });

  it("returns the contract error of a FAILED transaction, with its contract", async () => {
    const events = fixtures.failures.depositAboveWalletBalance.events.map((e) =>
      xdr.DiagnosticEvent.fromXdr(e, "base64")
    );
    const failed = {
      status: rpc.Api.GetTransactionStatus.FAILED,
      ledger: 9,
      latestLedgerCloseTime: VALID_UNTIL - 80,
      diagnosticEventsXdr: events,
    };
    const { server } = scriptedRpc([{ status: "PENDING" }], [failed]);
    const { outcome } = await run(server);
    expect(outcome).toMatchObject({
      kind: "failed",
      error: { kind: "contract", contractId: fixtures.nativeAsset, code: 10 },
    });
  });
});

describe("a vault call that read data outside of its footprint", () => {
  const recorded = JSON.parse(
    readFileSync(new URL("./vaultTxSend.fixtures.json", import.meta.url), "utf8")
  ) as { transactions: Record<string, rpc.Api.RawGetTransactionResponse> };

  // The SDK parses the raw answer, as it does for the page.
  function rpcWith(raw: rpc.Api.RawGetTransactionResponse): SendRpc {
    const real = new rpc.Server("https://rpc.invalid");
    (real as unknown as { _getTransaction: () => Promise<unknown> })._getTransaction = async () => raw;
    return {
      sendTransaction: async () => ({ status: "PENDING" }),
      getTransaction: (hash: string) => real.getTransaction(hash),
    } as unknown as SendRpc;
  }

  for (const name of ["depositNewPriceRound", "startEpochFeeRecipientBalance"]) {
    it(`gives the text about changed price data (${name})`, async () => {
      const { outcome } = await run(rpcWith(recorded.transactions[name]));
      if (outcome.kind !== "failed") throw new Error(`${name} did not fail`);
      expect(outcome.error).toEqual({ kind: "host", type: "Storage", code: "ExceededLimit" });
      expect(retryNoteText(outcome.error)).toBe(txStatusText.priceDataChanged);
      expect(notAppliedText(outcome.error)).toBe(txStatusText.priceDataChangedStartAgain);
    });
  }

  it("keeps the other texts for a failure with another host error or with no error", () => {
    const budget = { kind: "host", type: "Budget", code: "ExceededLimit" } as const;
    expect(retryNoteText(budget)).toBe(txStatusText.staleState);
    expect(retryNoteText(null)).toBe(txStatusText.staleState);
    expect(notAppliedText(null)).toBe(contractErrorText.unknownInLedger(null));
  });

  it("has customer texts with no em dash, no jargon and no promise", () => {
    for (const text of [txStatusText.priceDataChanged, txStatusText.priceDataChangedStartAgain]) {
      expect(text).not.toContain(String.fromCharCode(8212));
      expect(text).not.toMatch(/onchain|footprint|simulat|ledger|will (go|pass|work)/i);
    }
  });
});

describe("operationCodes", () => {
  function failedResult(results: xdr.OperationResult[]): xdr.TransactionResult {
    return new xdr.TransactionResult({
      feeCharged: xdr.Int64.fromString("100"),
      result: xdr.TransactionResultResult.txFailed(results),
      ext: xdr.TransactionResultExt.v0(),
    });
  }

  it("reads the inner code of an operation that ran, and the outer code of one that did not", () => {
    const lowReserve = xdr.OperationResult.opInner(
      xdr.OperationResultTr.changeTrust(xdr.ChangeTrustResult.changeTrustLowReserve())
    );
    const tooMany = xdr.OperationResult.opTooManySubentries();
    expect(operationCodes(failedResult([lowReserve]))).toEqual(["changeTrustLowReserve"]);
    expect(operationCodes(failedResult([tooMany]))).toEqual(["opTooManySubentries"]);
  });

  it("is empty with no result", () => {
    expect(operationCodes(undefined)).toEqual([]);
  });
});
