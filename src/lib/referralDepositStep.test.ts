import { describe, expect, it } from "vitest";
import { inviteState } from "./referralDepositStep";

const ZERO = BigInt(0);
const SOME = BigInt(25_000_000);
const newWallet = { ownCode: null, acceptedCode: null };

describe("invite code of the link at a deposit", () => {
  it("does nothing with no code", () => {
    expect(inviteState({ code: null, shares: ZERO, service: newWallet })).toEqual({ kind: "none" });
  });

  it("applies with the first deposit of a wallet that holds no shares", () => {
    expect(inviteState({ code: "AB23CD", shares: ZERO, service: newWallet })).toEqual({ kind: "accept", code: "AB23CD" });
  });

  it("applies for a wallet that has its own invite link", () => {
    const service = { ownCode: "ZZ99ZZ", acceptedCode: null };
    expect(inviteState({ code: "AB23CD", shares: ZERO, service })).toEqual({ kind: "accept", code: "AB23CD" });
  });

  it("does nothing for a wallet that accepted an invitation before", () => {
    const service = { ownCode: null, acceptedCode: "XY45ZW" };
    expect(inviteState({ code: "AB23CD", shares: ZERO, service })).toEqual({ kind: "none" });
    expect(inviteState({ code: "AB23CD", shares: SOME, service })).toEqual({ kind: "none" });
  });

  it("does nothing for the own code of the wallet", () => {
    const service = { ownCode: "AB23CD", acceptedCode: null };
    expect(inviteState({ code: "AB23CD", shares: ZERO, service })).toEqual({ kind: "none" });
  });

  it("cannot apply to a wallet that holds shares", () => {
    expect(inviteState({ code: "AB23CD", shares: SOME, service: newWallet })).toEqual({ kind: "holder", code: "AB23CD" });
  });

  it("says nothing about a holder while the invite service gives no answer", () => {
    expect(inviteState({ code: "AB23CD", shares: SOME, service: null })).toEqual({ kind: "none" });
  });

  it("is unknown with no answer of the invite service or of the share read", () => {
    expect(inviteState({ code: "AB23CD", shares: ZERO, service: null })).toEqual({ kind: "unknown", code: "AB23CD" });
    expect(inviteState({ code: "AB23CD", shares: null, service: newWallet })).toEqual({ kind: "unknown", code: "AB23CD" });
    expect(inviteState({ code: "AB23CD", shares: null, service: null })).toEqual({ kind: "unknown", code: "AB23CD" });
  });
});
