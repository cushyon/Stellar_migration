import { describe, expect, it, vi } from "vitest";
import {
  lockedBalance,
  readAccountBalance,
  readTrustline,
  spendableBalance,
  trustlineState,
  type AccountNumbers,
} from "./accountReads";

vi.mock("@/config/networkConfig", () => ({
  getNetworkConfig: () => ({ rpcUrl: "https://rpc.invalid" }),
}));

const XLM = BigInt(10_000_000);
const BASE_RESERVE = BigInt(5_000_000);
const ADDRESS = "GCITL5X5YDIN5PSPJILW6Q4HHCWI2EN6KGFEATHWNJG7M5SXAMJ4XLRB";

const plain: AccountNumbers = {
  balance: BigInt(100) * XLM,
  numSubEntries: 0,
  numSponsoring: 0,
  numSponsored: 0,
  sellingLiabilities: BigInt(0),
};

describe("lockedBalance", () => {
  it("is two base reserves for an account with no entry", () => {
    expect(lockedBalance(plain, BASE_RESERVE)).toBe(XLM);
  });

  it("adds one base reserve for each entry and each sponsored entry of another account", () => {
    expect(lockedBalance({ ...plain, numSubEntries: 3, numSponsoring: 1 }, BASE_RESERVE)).toBe(
      BigInt(3) * XLM
    );
  });

  it("does not count an entry that another account pays for", () => {
    expect(lockedBalance({ ...plain, numSubEntries: 3, numSponsored: 2 }, BASE_RESERVE)).toBe(
      BigInt(15_000_000)
    );
  });

  it("adds the XLM of the open sell offers", () => {
    expect(lockedBalance({ ...plain, sellingLiabilities: BigInt(25_000_000) }, BASE_RESERVE)).toBe(
      BigInt(35_000_000)
    );
  });

  it("uses the base reserve of the ledger", () => {
    expect(lockedBalance({ ...plain, numSubEntries: 1 }, XLM)).toBe(BigInt(3) * XLM);
  });
});

describe("spendableBalance", () => {
  it("is the balance minus the locked part", () => {
    expect(spendableBalance(plain, BASE_RESERVE)).toBe(BigInt(99) * XLM);
    expect(
      spendableBalance({ ...plain, numSubEntries: 2, sellingLiabilities: BigInt(40) * XLM }, BASE_RESERVE)
    ).toBe(BigInt(58) * XLM);
  });

  it("is 0, not a negative amount, when the balance is under the locked part", () => {
    expect(spendableBalance({ ...plain, balance: BigInt(4_000_000) }, BASE_RESERVE)).toBe(BigInt(0));
  });
});

function accountEntry(balance: bigint, numSubEntries: number, selling: bigint) {
  return {
    val: {
      type: "account",
      value: {
        balance,
        numSubEntries,
        seqNum: BigInt("26441291847958530"),
        ext: {
          type: "v1",
          v1: {
            liabilities: { buying: BigInt(0), selling },
            ext: { type: "v2", v2: { numSponsored: 0, numSponsoring: 1 } },
          },
        },
      },
    },
  };
}

function fakeServer(entries: unknown[] | Error, baseReserve: number | Error = 5_000_000) {
  return {
    getLedgerEntries: async () => {
      if (entries instanceof Error) throw entries;
      return { entries, latestLedger: 1 };
    },
    getLatestLedger: async () => {
      if (baseReserve instanceof Error) throw baseReserve;
      return { headerXdr: { baseReserve } };
    },
  } as unknown as Parameters<typeof readAccountBalance>[1];
}

describe("readAccountBalance", () => {
  it("gives the balance, the locked part, the spendable part and the sequence", async () => {
    const server = fakeServer([accountEntry(BigInt(100) * XLM, 2, BigInt(15_000_000))]);
    expect(await readAccountBalance(ADDRESS, server)).toEqual({
      ok: true,
      value: {
        exists: true,
        balance: BigInt(100) * XLM,
        locked: BigInt(40_000_000),
        spendable: BigInt(960_000_000),
        sequence: "26441291847958530",
      },
    });
  });

  it("reads an account entry with no extension", async () => {
    const entry = accountEntry(BigInt(3) * XLM, 0, BigInt(0));
    (entry.val.value as { ext: unknown }).ext = { type: "v0" };
    const answer = await readAccountBalance(ADDRESS, fakeServer([entry]));
    expect(answer.ok && answer.value.exists && answer.value.spendable).toBe(BigInt(2) * XLM);
  });

  it("says that the account does not exist when the RPC has no entry", async () => {
    expect(await readAccountBalance(ADDRESS, fakeServer([]))).toEqual({
      ok: true,
      value: { exists: false },
    });
  });

  it("is not available, and not an empty account, when a request fails", async () => {
    const unavailable = { ok: false, failure: { kind: "unavailable" } };
    expect(await readAccountBalance(ADDRESS, fakeServer(new Error("network")))).toEqual(unavailable);
    expect(
      await readAccountBalance(ADDRESS, fakeServer([accountEntry(XLM, 0, BigInt(0))], new Error("network")))
    ).toEqual(unavailable);
  });

  it("is not available for an address that is not valid", async () => {
    expect(await readAccountBalance("not-an-address", fakeServer([]))).toEqual({
      ok: false,
      failure: { kind: "unavailable" },
    });
  });
});

describe("trustlineState", () => {
  it("is none with no entry, and present with the authorized flag", () => {
    expect(trustlineState(null)).toEqual({ kind: "none" });
    expect(trustlineState({ flags: 1 })).toEqual({ kind: "present", authorized: true });
    // Flag 2 alone: the account can keep its offers but cannot receive the asset.
    expect(trustlineState({ flags: 2 })).toEqual({ kind: "present", authorized: false });
    expect(trustlineState({ flags: 0 })).toEqual({ kind: "present", authorized: false });
  });
});

describe("readTrustline", () => {
  // Testnet USDC of Circle, read on 2026-12-09: the contract name is "USDC:GBBD...FLA5".
  const USDC = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };
  const server = (entries: unknown[] | Error) =>
    ({
      getLedgerEntries: async () => {
        if (entries instanceof Error) throw entries;
        return { entries, latestLedger: 1 };
      },
    }) as unknown as Parameters<typeof readTrustline>[2];

  it("reads the flags of the entry", async () => {
    const entry = { val: { type: "trustline", value: { flags: 1, balance: BigInt(5), limit: BigInt(9) } } };
    expect(await readTrustline(ADDRESS, USDC, server([entry]))).toEqual({
      ok: true,
      value: { kind: "present", authorized: true },
    });
  });

  it("is none when the RPC has no entry, and not available when the request fails", async () => {
    expect(await readTrustline(ADDRESS, USDC, server([]))).toEqual({ ok: true, value: { kind: "none" } });
    expect(await readTrustline(ADDRESS, USDC, server(new Error("network")))).toEqual({
      ok: false,
      failure: { kind: "unavailable" },
    });
  });
});
