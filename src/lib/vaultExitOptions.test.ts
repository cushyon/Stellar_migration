import { describe, expect, it } from "vitest";
import type { EpochRead, OwnerPositionRead, Read, VaultStateRead } from "@/services/vaultReads";
import { exitOptions, isStopped } from "./vaultExitOptions";

const ok = <T,>(value: T): Read<T> => ({ ok: true, value });
const down: Read<never> = { ok: false, failure: { kind: "unavailable" } };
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
    depositCap: { ok: false, failure: { kind: "missing" } },
    shareValueSafe: down,
    ...over,
  };
}

function position(over: Partial<OwnerPositionRead> = {}): OwnerPositionRead {
  return {
    owner: "G",
    shares: ok(big(300)),
    value: ok(big(300)),
    maxDeposit: ok(big(0)),
    maxWithdraw: ok(big(300)),
    maxRedeem: ok(big(300)),
    ...over,
  };
}

describe("exitOptions", () => {
  it("offers Withdraw all when the vault holds the base asset for the whole position", () => {
    const options = exitOptions(position(), state());
    expect(options).toMatchObject({ redeemAll: true, shortOfBase: false, inKindWanted: false, available: big(300) });
  });

  it("asks for an exit in kind when the position is worth more than the base asset of the vault", () => {
    // v3: max_withdraw and max_redeem do not see the vault balance.
    const v3 = exitOptions(position({ value: ok(big(900)), maxWithdraw: ok(big(900)), maxRedeem: ok(big(300)) }), state());
    expect(v3).toMatchObject({ redeemAll: false, shortOfBase: true, inKindWanted: true, available: big(700) });
    // v4: both limits already hold the vault balance.
    const v4 = exitOptions(position({ value: ok(big(900)), maxWithdraw: ok(big(700)), maxRedeem: ok(big(233)) }), state());
    expect(v4).toMatchObject({ redeemAll: false, shortOfBase: true, inKindWanted: true, available: big(700) });
  });

  it("does not offer Withdraw all when max_redeem is under the shares", () => {
    const options = exitOptions(position({ maxRedeem: ok(big(299)) }), state());
    expect(options.redeemAll).toBe(false);
  });

  it("asks for an exit in kind after the stop, also when the vault holds enough of the base asset", () => {
    const options = exitOptions(position(), state({ strategyStopped: ok(true) }));
    expect(options).toMatchObject({ redeemAll: true, stopped: true, inKindWanted: true });
  });

  it("offers nothing with no shares or with a read that failed", () => {
    expect(exitOptions(position({ shares: ok(big(0)), value: ok(big(0)) }), state())).toMatchObject({
      redeemAll: false,
      inKindWanted: false,
    });
    // The price feed blocks the value read: no figure, no offer.
    expect(exitOptions(position({ value: down }), state())).toMatchObject({
      redeemAll: false,
      shortOfBase: false,
      inKindWanted: false,
    });
    expect(exitOptions(position(), state({ assetHeld: down }))).toMatchObject({
      redeemAll: false,
      available: null,
    });
    expect(exitOptions(null, null)).toMatchObject({ shares: null, redeemAll: false, inKindWanted: false });
  });
});

describe("isStopped", () => {
  it("is true for a recorded stop, also when the live view fails", () => {
    const recorded = { ...liveEpoch, stoppedAt: big(1_796_000_000) };
    expect(isStopped({ epoch: ok(recorded), strategyStopped: down })).toBe(true);
  });

  it("is true for a live stop, and false with no stop or a v3 epoch", () => {
    expect(isStopped({ epoch: ok(liveEpoch), strategyStopped: ok(true) })).toBe(true);
    expect(isStopped({ epoch: ok(liveEpoch), strategyStopped: ok(false) })).toBe(false);
    expect(isStopped({ epoch: ok({ ...liveEpoch, stoppedAt: big(0) }), strategyStopped: ok(false) })).toBe(false);
  });
});
