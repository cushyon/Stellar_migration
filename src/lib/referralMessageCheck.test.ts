import { describe, expect, it } from "vitest";
import { referralText } from "@/content/customerText";
import { referralMessageMatches, referralRefusalText, rewardStatus } from "./referralMessageCheck";

const WALLET = "GCITL5X5YDIN5PSPJILW6Q4HHCWI2EN6KGFEATHWNJG7M5SXAMJ4XLRB";
const OTHER_WALLET = "GA222IF5CAODCVDK7IAACYHQDDERQFZXF66QYIXJ7S347HC3EPWEWLWO";
const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const claim = { kind: "claim", wallet: WALLET, vault: VAULT, code: "AB23CD" } as const;
const link = { kind: "link", wallet: WALLET } as const;

// The texts of the indexer (backend referralMessage.ts), with the app domain set.
function claimText(network: string, wallet = WALLET, vault = VAULT, code = "AB23CD") {
  return [
    "Cushion invitation",
    "",
    `I accept the invitation with the code ${code}.`,
    "The person who invited me may receive a part of the performance fee that I pay in this vault. My own fees do not change.",
    "Cushion lists this invitation in a public log, with my wallet address and this code.",
    "",
    "Signing this message is free. It sends no transaction and it cannot move my funds.",
    "",
    "App: app.example.org",
    `Network: ${network}`,
    `Vault: ${vault}`,
    `Wallet: ${wallet}`,
    "Date: 2026-12-09T12:00:00Z",
  ].join("\n");
}

function linkText(network: string, wallet = WALLET) {
  return [
    "Cushion invite link",
    "",
    "Please create my Cushion invite link.",
    "When someone joins with my link, I may receive a part of the performance fee that they pay. Their fees do not change.",
    "Cushion lists the invitations that use my link, and their rewards, in a public log with my wallet address.",
    "",
    "Signing this message is free. It sends no transaction and it cannot move my funds.",
    "",
    "App: app.example.org",
    `Network: ${network}`,
    `Wallet: ${wallet}`,
    "Date: 2026-12-09T12:00:00Z",
  ].join("\n");
}

// The live testnet text on 2026-12-09: the app domain has no value.
const legacy = `Cushion referral\nI was referred by the code AB23CD.\nwallet: ${WALLET}\nvault: ${VAULT}\nissued: 1796811226`;

describe("referralMessageMatches", () => {
  it("accepts a text of the network of the build only", () => {
    expect(referralMessageMatches(claimText("Stellar Testnet"), claim, "testnet")).toBe(true);
    expect(referralMessageMatches(claimText("Stellar Mainnet"), claim, "mainnet")).toBe(true);
    expect(referralMessageMatches(claimText("Stellar Mainnet"), claim, "testnet")).toBe(false);
    expect(referralMessageMatches(claimText("Stellar Testnet"), claim, "mainnet")).toBe(false);
    expect(referralMessageMatches(linkText("Stellar Mainnet"), link, "mainnet")).toBe(true);
    expect(referralMessageMatches(linkText("Stellar Testnet"), link, "mainnet")).toBe(false);
  });

  it("refuses a text for another wallet, vault or code", () => {
    expect(referralMessageMatches(claimText("Stellar Testnet", OTHER_WALLET), claim, "testnet")).toBe(false);
    expect(referralMessageMatches(claimText("Stellar Testnet", WALLET, "COTHER"), claim, "testnet")).toBe(false);
    expect(referralMessageMatches(claimText("Stellar Testnet", WALLET, VAULT, "ZZ99ZZ"), claim, "testnet")).toBe(false);
    expect(referralMessageMatches(linkText("Stellar Testnet", OTHER_WALLET), link, "testnet")).toBe(false);
  });

  it("refuses a claim text in place of a link text, and the reverse", () => {
    expect(referralMessageMatches(claimText("Stellar Testnet"), link, "testnet")).toBe(false);
    expect(referralMessageMatches(linkText("Stellar Testnet"), claim, "testnet")).toBe(false);
  });

  it("accepts the claim text of before on a testnet build only", () => {
    expect(referralMessageMatches(legacy, claim, "testnet")).toBe(true);
    expect(referralMessageMatches(legacy, claim, "mainnet")).toBe(false);
    expect(referralMessageMatches(legacy, { ...claim, code: "ZZ99ZZ" }, "testnet")).toBe(false);
    expect(referralMessageMatches(legacy, link, "testnet")).toBe(false);
  });
});

describe("referralRefusalText", () => {
  it("gives one text for each code of the service", () => {
    const cases: [string, string][] = [
      ["claim_expired", referralText.claimExpired],
      ["signature_invalid", referralText.signatureInvalid],
      ["code_unknown", referralText.codeUnknown],
      ["self_referral", referralText.selfReferral],
      ["already_holder", referralText.alreadyHolder],
      ["vault_mismatch", referralText.vaultMismatch],
      ["request_invalid", referralText.requestInvalid],
      ["rate_limited", referralText.rateLimited],
      ["service_unavailable", referralText.networkCheckFailed],
      ["not_found", referralText.notFound],
      ["internal_error", referralText.ourSide],
      ["a_new_code", referralText.ourSide],
    ];
    for (const [code, text] of cases) expect(referralRefusalText({ status: 400, code }, "claim")).toBe(text);
    expect(referralRefusalText({ status: 400, code: "claim_expired" }, "link")).toBe(referralText.linkExpired);
  });

  it("says that the service is down when no answer came, or a 5xx with no code", () => {
    expect(referralRefusalText({ status: null, code: null }, "claim")).toBe(referralText.serviceDown);
    expect(referralRefusalText({ status: 502, code: null }, "link")).toBe(referralText.serviceDown);
    expect(referralRefusalText({ status: 500, code: "internal_error" }, "link")).toBe(referralText.ourSide);
  });
});

describe("rewardStatus", () => {
  it("knows pending and paid only", () => {
    expect(rewardStatus("pending")).toBe("pending");
    expect(rewardStatus("paid")).toBe("paid");
    expect(rewardStatus("held")).toBe("unknown");
  });
});
