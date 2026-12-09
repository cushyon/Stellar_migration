import type { StellarNetwork } from "@/config/networkConfigCheck";
import { referralText } from "@/content/customerText";

/**
 * The checks of a referral text before the wallet signs it. The indexer builds the text. The
 * app checks that it names this wallet, this vault, this code and this network, so that a
 * signature for one network cannot be used on the other one.
 */
export type ReferralMessage =
  | { kind: "claim"; wallet: string; vault: string; code: string }
  | { kind: "link"; wallet: string };

const NETWORK_NAME: Record<StellarNetwork, string> = {
  testnet: "Stellar Testnet",
  mainnet: "Stellar Mainnet",
};

function field(lines: string[], label: string): string | null {
  const line = lines.find((l) => l.startsWith(label));
  return line ? line.slice(label.length) : null;
}

/** True when the text names the expected fields and the network of this build. */
export function referralMessageMatches(message: string, expected: ReferralMessage, network: StellarNetwork): boolean {
  const lines = message.split("\n");
  const networkLine = field(lines, "Network: ");

  if (networkLine == null) {
    // The claim text of before has no network line. The indexer sends it on testnet only, while
    // its app domain has no value. A mainnet build never signs it.
    if (network !== "testnet" || expected.kind !== "claim") return false;
    return (
      lines.length === 5 &&
      lines[0] === "Cushion referral" &&
      lines[1] === `I was referred by the code ${expected.code}.` &&
      lines[2] === `wallet: ${expected.wallet}` &&
      lines[3] === `vault: ${expected.vault}` &&
      /^issued: \d+$/.test(lines[4])
    );
  }

  if (networkLine !== NETWORK_NAME[network]) return false;
  if (field(lines, "Wallet: ") !== expected.wallet) return false;
  if (expected.kind === "link") return lines[0] === "Cushion invite link" && field(lines, "Vault: ") == null;
  return (
    lines[0] === "Cushion invitation" &&
    field(lines, "Vault: ") === expected.vault &&
    lines.includes(`I accept the invitation with the code ${expected.code}.`)
  );
}

/** The refusal of the invite service, or a request that got no answer. */
export interface ReferralRefusal {
  /** Null when the request got no answer. */
  status: number | null;
  /** The code of the error body, e.g. "code_unknown". Null when the body has none. */
  code: string | null;
}

/** The customer text of a refusal of a confirmation ("claim") or of a new invite link ("link"). */
export function referralRefusalText(refusal: ReferralRefusal, action: ReferralMessage["kind"]): string {
  if (refusal.status == null) return referralText.serviceDown;
  switch (refusal.code) {
    case "claim_expired":
      return action === "claim" ? referralText.claimExpired : referralText.linkExpired;
    case "signature_invalid":
      return referralText.signatureInvalid;
    case "code_unknown":
      return referralText.codeUnknown;
    case "self_referral":
      return referralText.selfReferral;
    case "already_holder":
      return referralText.alreadyHolder;
    case "vault_mismatch":
      return referralText.vaultMismatch;
    case "request_invalid":
      return referralText.requestInvalid;
    case "rate_limited":
      return referralText.rateLimited;
    case "service_unavailable":
      return referralText.networkCheckFailed;
    case "not_found":
      return referralText.notFound;
    default:
      // internal_error, or an answer that the app does not know.
      return refusal.status >= 500 && refusal.code == null ? referralText.serviceDown : referralText.ourSide;
  }
}

/** The public status of a reward. Another word from the service shows as "not available". */
export function rewardStatus(status: string): "pending" | "paid" | "unknown" {
  return status === "pending" || status === "paid" ? status : "unknown";
}
