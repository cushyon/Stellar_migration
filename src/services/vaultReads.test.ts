import { readFileSync } from "node:fs";
import { Address, Asset, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkVaultIdentity,
  classicAssetOf,
  decodeConfig,
  decodeEpoch,
  decodePayouts,
  forgetMissingViews,
  isPriceFeedFailure,
  quoteExitInKind,
  readSafeAsset,
  readVaultGovernance,
  readVaultSnapshot,
  readView,
  snapshotIsBehind,
  vaultIdentityProblem,
  type Read,
  type Simulate,
} from "./vaultReads";

vi.mock("@/config/networkConfig", () => ({
  getNetworkConfig: () => ({
    rpcUrl: "https://rpc.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
}));

// Raw answers of the testnet RPC for vault v3, recorded on 2026-12-09.
const fixtures = JSON.parse(
  readFileSync(new URL("../lib/contractErrorOrigin.fixtures.json", import.meta.url), "utf8")
) as {
  vault: string;
  nativeAsset: string;
  failures: Record<string, { error: string; events: string[] }>;
  returnValues: Record<string, string>;
};

const VAULT = fixtures.vault;
const XLM = fixtures.nativeAsset;
const OWNER = "GCITL5X5YDIN5PSPJILW6Q4HHCWI2EN6KGFEATHWNJG7M5SXAMJ4XLRB";

type Answer = rpc.Api.SimulateTransactionResponse;

function value(scVal: xdr.ScVal): Answer {
  return { result: { retval: scVal, auth: [] }, events: [], latestLedger: 1 } as unknown as Answer;
}

function recorded(method: string): Answer {
  return value(xdr.ScVal.fromXdr(fixtures.returnValues[method], "base64"));
}

function refusal(name: string): Answer {
  const raw = fixtures.failures[name];
  return rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1,
    error: raw.error,
    events: raw.events,
  } as rpc.Api.RawSimulateTransactionResponse);
}

const i128 = (amount: number) => nativeToScVal(BigInt(amount), { type: "i128" });

/** A vault v3 with one holder. Each entry is the answer of one view. */
function v3Answers(shares = 998_123_723): Record<string, Answer> {
  return {
    [`${VAULT}.paused`]: value(nativeToScVal(false)),
    [`${VAULT}.strategy_stopped`]: value(nativeToScVal(false)),
    [`${VAULT}.get_epoch`]: recorded("get_epoch"),
    [`${VAULT}.total_assets`]: value(i128(999_944_720)),
    [`${VAULT}.total_supply`]: value(i128(1_001_411_142_784)),
    [`${VAULT}.get_config`]: recorded("get_config"),
    [`${XLM}.balance`]: value(i128(711_801_756)),
    [`${VAULT}.get_deposit_cap`]: refusal("missingFunction"),
    [`${VAULT}.share_value_safe`]: value(i128(9_200_000_000_000)),
    [`${VAULT}.balance`]: value(i128(shares)),
    [`${VAULT}.max_deposit`]: value(i128(5_000_000_000)),
    [`${VAULT}.max_withdraw`]: value(i128(996_662)),
    [`${VAULT}.max_redeem`]: value(i128(shares)),
    [`${VAULT}.preview_redeem`]: value(i128(996_662)),
  };
}

function fakeRpc(answers: Record<string, Answer | Error>) {
  const calls: string[] = [];
  const simulate: Simulate = async (contractId, method) => {
    const key = `${contractId}.${method}`;
    calls.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`no answer for ${key}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { simulate, calls };
}

const asBigint = (native: unknown) => (typeof native === "bigint" ? native : undefined);

beforeEach(() => {
  forgetMissingViews();
});

describe("decodeEpoch", () => {
  it("reads the epoch of vault v3 by field name, with no stop time", () => {
    const native = scValToNative(xdr.ScVal.fromXdr(fixtures.returnValues.get_epoch, "base64"));
    const epoch = decodeEpoch(native);
    expect(epoch?.active).toBe(true);
    expect(typeof epoch?.initial).toBe("bigint");
    expect(typeof epoch?.hwm).toBe("bigint");
    expect(typeof epoch?.floor).toBe("bigint");
    expect(epoch?.stoppedAt).toBeNull();
  });

  it("reads the stop time of a v4 epoch", () => {
    const native = { initial: BigInt(5), hwm: BigInt(6), floor: BigInt(3), active: false, stopped_at: BigInt(1700) };
    expect(decodeEpoch(native)).toEqual({
      initial: BigInt(5),
      hwm: BigInt(6),
      floor: BigInt(3),
      active: false,
      stoppedAt: BigInt(1700),
    });
  });

  it("gives no value when a field is missing or has another type", () => {
    expect(decodeEpoch({ initial: BigInt(5), hwm: BigInt(6), floor: BigInt(3) })).toBeUndefined();
    expect(decodeEpoch({ initial: "5", hwm: BigInt(6), floor: BigInt(3), active: true })).toBeUndefined();
    expect(
      decodeEpoch({ initial: BigInt(5), hwm: BigInt(6), floor: BigInt(3), active: true, stopped_at: "soon" })
    ).toBeUndefined();
    expect(decodeEpoch(null)).toBeUndefined();
  });
});

describe("decodeConfig", () => {
  const v3 = scValToNative(xdr.ScVal.fromXdr(fixtures.returnValues.get_config, "base64")) as Record<
    string,
    unknown
  >;

  it("reads the config of vault v3 by field name, with no v4 field", () => {
    expect(decodeConfig(v3)).toEqual({
      safeAsset: "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F",
      floorBps: 6000,
      lockinBps: 1900,
      mgmtFeeBps: 100,
      perfFeeBps: 2000,
      allowedRouters: ["CCGOV33LSUL532CMG5BOTJFANJ3STUKWOLBMYXRWIL2EDDUKJNASSPKZ"],
      reflectorId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      entryFeeBps: null,
      restartDelay: null,
    });
  });

  it("reads the two v4 fields when the config has them", () => {
    const config = decodeConfig({ ...v3, entry_fee_bps: 25, restart_delay: BigInt(86_400) });
    expect(config?.entryFeeBps).toBe(25);
    expect(config?.restartDelay).toBe(BigInt(86_400));
  });

  it("ignores a field that it does not know", () => {
    expect(decodeConfig({ ...v3, new_field: 1 })?.floorBps).toBe(6000);
  });

  it("gives no value when a field is missing or has another type", () => {
    const withoutFloor = { ...v3 };
    delete withoutFloor.floor_bps;
    expect(decodeConfig(withoutFloor)).toBeUndefined();
    expect(decodeConfig({ ...v3, entry_fee_bps: "25" })).toBeUndefined();
  });
});

describe("readView", () => {
  it("gives the decoded value", async () => {
    const { simulate } = fakeRpc({ [`${VAULT}.total_assets`]: value(i128(42)) });
    expect(await readView(simulate, VAULT, "total_assets", [], asBigint)).toEqual({
      ok: true,
      value: BigInt(42),
    });
  });

  it("is not available when the RPC does not answer", async () => {
    const { simulate } = fakeRpc({ [`${VAULT}.total_assets`]: new Error("network") });
    expect(await readView(simulate, VAULT, "total_assets", [], asBigint)).toEqual({
      ok: false,
      failure: { kind: "unavailable" },
    });
  });

  it("is not available when the value has another type, and never becomes 0", async () => {
    const { simulate } = fakeRpc({ [`${VAULT}.total_assets`]: value(nativeToScVal("text")) });
    expect(await readView(simulate, VAULT, "total_assets", [], asBigint)).toEqual({
      ok: false,
      failure: { kind: "unavailable" },
    });
  });

  it("keeps the contract and the code of a refusal", async () => {
    const { simulate } = fakeRpc({ [`${VAULT}.total_assets`]: refusal("depositZero") });
    expect(await readView(simulate, VAULT, "total_assets", [], asBigint)).toEqual({
      ok: false,
      failure: { kind: "refused", error: { kind: "contract", contractId: VAULT, code: 10 } },
    });
  });

  it("marks a function that the contract does not have, and does not ask again", async () => {
    const { simulate, calls } = fakeRpc({ [`${VAULT}.get_deposit_cap`]: refusal("missingFunction") });
    const missing = { ok: false, failure: { kind: "missing" } };
    expect(await readView(simulate, VAULT, "get_deposit_cap", [], asBigint)).toEqual(missing);
    expect(await readView(simulate, VAULT, "get_deposit_cap", [], asBigint)).toEqual(missing);
    expect(calls).toHaveLength(1);
  });
});

describe("readVaultSnapshot", () => {
  it("reads the state, the position and the limits of a v3 vault in one batch", async () => {
    const { simulate, calls } = fakeRpc(v3Answers());
    const snapshot = await readVaultSnapshot(VAULT, OWNER, simulate);

    expect(snapshot.state.paused).toEqual({ ok: true, value: false });
    expect(snapshot.state.strategyStopped).toEqual({ ok: true, value: false });
    expect(snapshot.state.totalAssets).toEqual({ ok: true, value: BigInt(999_944_720) });
    expect(snapshot.state.totalSupply).toEqual({ ok: true, value: BigInt(1_001_411_142_784) });
    expect(snapshot.state.assetHeld).toEqual({ ok: true, value: BigInt(711_801_756) });
    expect(snapshot.state.epoch.ok && snapshot.state.epoch.value.active).toBe(true);
    expect(snapshot.state.config.ok && snapshot.state.config.value.floorBps).toBe(6000);
    expect(snapshot.state.depositCap).toEqual({ ok: false, failure: { kind: "missing" } });
    expect(snapshot.state.shareValueSafe).toEqual({ ok: true, value: BigInt(9_200_000_000_000) });

    expect(snapshot.position).toEqual({
      owner: OWNER,
      shares: { ok: true, value: BigInt(998_123_723) },
      value: { ok: true, value: BigInt(996_662) },
      maxDeposit: { ok: true, value: BigInt(5_000_000_000) },
      maxWithdraw: { ok: true, value: BigInt(996_662) },
      maxRedeem: { ok: true, value: BigInt(998_123_723) },
    });
    expect(calls).toHaveLength(14);

    // The next batch does not ask for the v4 view that the vault does not have.
    await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(calls).toHaveLength(27);
  });

  it("asks for the balance with the address of the owner, and for the value with the shares", async () => {
    const seen: Record<string, unknown[]> = {};
    const answers = v3Answers();
    const simulate: Simulate = async (contractId, method, args) => {
      seen[`${contractId}.${method}`] = args.map((arg) => scValToNative(arg));
      return answers[`${contractId}.${method}`];
    };
    await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(seen[`${VAULT}.balance`]).toEqual([OWNER]);
    expect(seen[`${VAULT}.max_withdraw`]).toEqual([OWNER]);
    expect(seen[`${XLM}.balance`]).toEqual([VAULT]);
    expect(seen[`${VAULT}.preview_redeem`]).toEqual([BigInt(998_123_723)]);
  });

  it("reads only the state when no wallet is connected", async () => {
    const { simulate, calls } = fakeRpc(v3Answers());
    const snapshot = await readVaultSnapshot(VAULT, null, simulate);
    expect(snapshot.position).toBeNull();
    expect(snapshot.state.totalAssets.ok).toBe(true);
    expect(calls).toHaveLength(9);
  });

  it("gives a value of 0 for 0 shares without a call", async () => {
    const { simulate, calls } = fakeRpc(v3Answers(0));
    const snapshot = await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(snapshot.position?.shares).toEqual({ ok: true, value: BigInt(0) });
    expect(snapshot.position?.value).toEqual({ ok: true, value: BigInt(0) });
    expect(calls).not.toContain(`${VAULT}.preview_redeem`);
  });

  it("names the oldest ledger of its answers, so a batch from before a transaction is seen", async () => {
    const answers = v3Answers();
    // One node of the RPC is two ledgers late for one read.
    const ledgers: Record<string, number> = { [`${VAULT}.total_assets`]: 118 };
    const simulate: Simulate = async (contractId, method) => {
      const key = `${contractId}.${method}`;
      const answer = answers[key];
      if (!answer) throw new Error(`no answer for ${key}`);
      return { ...answer, latestLedger: ledgers[key] ?? 120 };
    };
    const snapshot = await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(snapshot.ledger).toBe(118);
    expect(snapshotIsBehind(snapshot, 118)).toBe(false);
    expect(snapshotIsBehind(snapshot, 119)).toBe(true);
  });

  it("names no ledger when no read answers, and such a batch counts as behind", async () => {
    const simulate: Simulate = async () => {
      throw new Error("the RPC gives no answer");
    };
    const snapshot = await readVaultSnapshot(VAULT, null, simulate);
    expect(snapshot.ledger).toBeNull();
    expect(snapshotIsBehind(snapshot, 1)).toBe(true);
  });

  it("gives no value, and not 0, when the read of the shares fails", async () => {
    const { simulate, calls } = fakeRpc({ ...v3Answers(), [`${VAULT}.balance`]: new Error("network") });
    const snapshot = await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(snapshot.position?.shares).toEqual({ ok: false, failure: { kind: "unavailable" } });
    expect(snapshot.position?.value).toEqual({ ok: false, failure: { kind: "unavailable" } });
    expect(snapshot.position?.maxWithdraw.ok).toBe(true);
    expect(calls).not.toContain(`${VAULT}.preview_redeem`);
  });

  it("keeps the other reads when one read fails", async () => {
    const { simulate } = fakeRpc({
      ...v3Answers(),
      [`${VAULT}.total_assets`]: new Error("network"),
      [`${VAULT}.preview_redeem`]: refusal("depositZero"),
    });
    const snapshot = await readVaultSnapshot(VAULT, OWNER, simulate);
    expect(snapshot.state.totalAssets).toEqual({ ok: false, failure: { kind: "unavailable" } });
    expect(snapshot.state.paused).toEqual({ ok: true, value: false });
    expect(snapshot.position?.shares).toEqual({ ok: true, value: BigInt(998_123_723) });
    expect(snapshot.position?.value.ok).toBe(false);
  });

  it("reads the deposit cap of a vault that has the view", async () => {
    const { simulate } = fakeRpc({ ...v3Answers(), [`${VAULT}.get_deposit_cap`]: value(i128(77)) });
    const snapshot = await readVaultSnapshot(VAULT, null, simulate);
    expect(snapshot.state.depositCap).toEqual({ ok: true, value: BigInt(77) });
  });
});

describe("readVaultGovernance", () => {
  it("gives no value on a v3 vault", async () => {
    const { simulate } = fakeRpc({
      [`${VAULT}.code_locked`]: refusal("missingFunction"),
      [`${VAULT}.get_pending_admin`]: refusal("missingFunction"),
    });
    expect(await readVaultGovernance(VAULT, simulate)).toEqual({
      codeLocked: { ok: false, failure: { kind: "missing" } },
      pendingAdmin: { ok: false, failure: { kind: "missing" } },
    });
  });

  it("reads the lock and the pending admin of a vault that has the views", async () => {
    const withAdmin = fakeRpc({
      [`${VAULT}.code_locked`]: value(nativeToScVal(true)),
      [`${VAULT}.get_pending_admin`]: value(new Address(OWNER).toScVal()),
    });
    expect(await readVaultGovernance(VAULT, withAdmin.simulate)).toEqual({
      codeLocked: { ok: true, value: true },
      pendingAdmin: { ok: true, value: OWNER },
    });
    const noAdmin = fakeRpc({
      [`${VAULT}.code_locked`]: value(nativeToScVal(false)),
      [`${VAULT}.get_pending_admin`]: value(xdr.ScVal.scvVoid()),
    });
    expect((await readVaultGovernance(VAULT, noAdmin.simulate)).pendingAdmin).toEqual({
      ok: true,
      value: null,
    });
  });
});

describe("isPriceFeedFailure", () => {
  const refused = (contractId: string | null, code: number): Read<bigint> => ({
    ok: false,
    failure: { kind: "refused", error: { kind: "contract", contractId, code } },
  });

  it("is true for the three price errors of the vault", () => {
    for (const code of [40, 41, 42]) expect(isPriceFeedFailure(refused(VAULT, code), VAULT)).toBe(true);
  });

  it("is false for another code, another contract, or an unknown contract", () => {
    expect(isPriceFeedFailure(refused(VAULT, 12), VAULT)).toBe(false);
    expect(isPriceFeedFailure(refused(XLM, 40), VAULT)).toBe(false);
    expect(isPriceFeedFailure(refused(null, 40), VAULT)).toBe(false);
    expect(isPriceFeedFailure({ ok: false, failure: { kind: "unavailable" } }, VAULT)).toBe(false);
    expect(isPriceFeedFailure({ ok: true, value: BigInt(1) }, VAULT)).toBe(false);
  });
});

describe("vault identity", () => {
  const expected = { assetContractId: XLM, shareDecimals: 10 };
  const read = <T,>(answer: T): Read<T> => ({ ok: true, value: answer });
  const noAnswer: Read<never> = { ok: false, failure: { kind: "unavailable" } };

  it("finds no problem when the vault agrees with the configuration", () => {
    expect(vaultIdentityProblem(read(XLM), read(10), expected)).toBeNull();
  });

  it("finds a problem when the asset or the decimals differ", () => {
    expect(vaultIdentityProblem(read(VAULT), read(10), expected)).toContain("asset");
    expect(vaultIdentityProblem(read(XLM), read(7), expected)).toContain("7 share decimals");
  });

  it("finds no problem when a read fails", () => {
    expect(vaultIdentityProblem(noAnswer, noAnswer, expected)).toBeNull();
    expect(vaultIdentityProblem(noAnswer, read(10), expected)).toBeNull();
  });

  it("checks a vault one time and keeps the answer", async () => {
    const good = fakeRpc({
      [`${VAULT}.asset`]: value(new Address(XLM).toScVal()),
      [`${VAULT}.decimals`]: value(nativeToScVal(10, { type: "u32" })),
    });
    expect(await checkVaultIdentity(VAULT, expected, good.simulate)).toBeNull();
    expect(await checkVaultIdentity(VAULT, expected, good.simulate)).toBeNull();
    expect(good.calls).toHaveLength(2);

    const other = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
    const bad = fakeRpc({
      [`${other}.asset`]: value(new Address(XLM).toScVal()),
      [`${other}.decimals`]: value(nativeToScVal(7, { type: "u32" })),
    });
    expect(await checkVaultIdentity(other, expected, bad.simulate)).toContain("7 share decimals");
    expect(await checkVaultIdentity(other, expected, bad.simulate)).toContain("7 share decimals");
    expect(bad.calls).toHaveLength(2);
  });
});

describe("the safe asset and the exit in kind", () => {
  const PASSPHRASE = "Test SDF Network ; September 2015";
  // Circle USDC on testnet, and its asset contract (read on 2026-12-09).
  const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
  const CLASSIC_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
  // The USDC token of the testnet vault v3: a contract token with no classic form.
  const TOKEN_USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

  it("finds the classic asset only when the name gives back the same contract", () => {
    expect(new Asset("USDC", ISSUER).contractId(PASSPHRASE)).toBe(CLASSIC_USDC);
    expect(classicAssetOf(`USDC:${ISSUER}`, CLASSIC_USDC, PASSPHRASE)).toEqual({ code: "USDC", issuer: ISSUER });
    // A token can choose any name: the same name on another contract is not that asset.
    expect(classicAssetOf(`USDC:${ISSUER}`, TOKEN_USDC, PASSPHRASE)).toBeNull();
    expect(classicAssetOf("USDCoin", TOKEN_USDC, PASSPHRASE)).toBeNull();
    expect(classicAssetOf("native", XLM, PASSPHRASE)).toBeNull();
  });

  it("finds Circle USDC on mainnet, and not with the testnet passphrase", () => {
    // Read on mainnet on 2026-12-10: the name of this contract is "USDC:<issuer>".
    const MAINNET = "Public Global Stellar Network ; September 2015";
    const MAINNET_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const MAINNET_USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
    expect(classicAssetOf(`USDC:${MAINNET_ISSUER}`, MAINNET_USDC, MAINNET)).toEqual({
      code: "USDC",
      issuer: MAINNET_ISSUER,
    });
    expect(classicAssetOf(`USDC:${MAINNET_ISSUER}`, MAINNET_USDC, PASSPHRASE)).toBeNull();
  });

  it("reads the symbol, the decimals and the classic form of the safe asset", async () => {
    const { simulate } = fakeRpc({
      [`${CLASSIC_USDC}.name`]: value(nativeToScVal(`USDC:${ISSUER}`)),
      [`${CLASSIC_USDC}.symbol`]: value(nativeToScVal("USDC")),
      [`${CLASSIC_USDC}.decimals`]: value(nativeToScVal(7, { type: "u32" })),
    });
    const read = await readSafeAsset(CLASSIC_USDC, simulate);
    expect(read).toEqual({
      ok: true,
      value: { contractId: CLASSIC_USDC, symbol: "USDC", decimals: 7, classic: { code: "USDC", issuer: ISSUER } },
    });
  });

  it("asks again after a failed read", async () => {
    const down = fakeRpc({ [`${TOKEN_USDC}.name`]: new Error("down"), [`${TOKEN_USDC}.symbol`]: new Error("down"), [`${TOKEN_USDC}.decimals`]: new Error("down") });
    expect((await readSafeAsset(TOKEN_USDC, down.simulate)).ok).toBe(false);
    const up = fakeRpc({
      [`${TOKEN_USDC}.name`]: value(nativeToScVal("USDCoin")),
      [`${TOKEN_USDC}.symbol`]: value(nativeToScVal("USDC")),
      [`${TOKEN_USDC}.decimals`]: value(nativeToScVal(7, { type: "u32" })),
    });
    const read = await readSafeAsset(TOKEN_USDC, up.simulate);
    expect(read).toMatchObject({ ok: true, value: { symbol: "USDC", classic: null } });
  });

  it("decodes the payout pairs and refuses another shape", () => {
    expect(decodePayouts([[XLM, BigInt(5)], [TOKEN_USDC, BigInt(7)]])).toEqual([
      { asset: XLM, amount: BigInt(5) },
      { asset: TOKEN_USDC, amount: BigInt(7) },
    ]);
    expect(decodePayouts([])).toEqual([]);
    expect(decodePayouts([[XLM]])).toBeUndefined();
    expect(decodePayouts(BigInt(5))).toBeUndefined();
  });

  it("quotes the exit in kind, and reports the refusal of vault v3 before the stop", async () => {
    const pays = xdr.ScVal.scvVec([
      xdr.ScVal.scvVec([new Address(XLM).toScVal(), i128(766_711_672)]),
      xdr.ScVal.scvVec([new Address(TOKEN_USDC).toScVal(), i128(12_000)]),
    ]);
    const v4 = fakeRpc({ [`${VAULT}.redeem_in_kind`]: value(pays) });
    expect(await quoteExitInKind(VAULT, OWNER, BigInt(998_123_723), OWNER, v4.simulate)).toEqual({
      ok: true,
      value: [
        { asset: XLM, amount: BigInt(766_711_672) },
        { asset: TOKEN_USDC, amount: BigInt(12_000) },
      ],
    });
    const v3 = fakeRpc({ [`${VAULT}.redeem_in_kind`]: refusal("redeemInKindNotStopped") });
    const read = await quoteExitInKind(VAULT, OWNER, BigInt(998_123_723), OWNER, v3.simulate);
    expect(read).toMatchObject({ ok: false, failure: { kind: "refused" } });
  });
});
