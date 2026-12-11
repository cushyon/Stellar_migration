import { getNetworkConfig } from "@/config/networkConfig";
import { inviteStepText, referralText } from "@/content/customerText";
import { referralMessageMatches, referralRefusalText, type ReferralMessage } from "@/lib/referralMessageCheck";
import { fetchReferralMessage, postReferralClaim } from "@/services/indexer";
import { assertWalletNetwork } from "@/services/walletSigning";

/** Signs a referral text after the checks. Returns the signature, or the text of the problem. */
export async function signReferralText(
  message: string,
  expected: ReferralMessage,
  address: string
): Promise<{ ok: true; signature: string } | { ok: false; text: string }> {
  const { network, networkPassphrase } = getNetworkConfig();
  if (!referralMessageMatches(message, expected, network)) return { ok: false, text: referralText.messageMismatch };
  const claim = expected.kind === "claim";
  try {
    await assertWalletNetwork();
  } catch (e) {
    // Our own text: the wallet is on another network.
    return { ok: false, text: e instanceof Error ? e.message : referralText.noSignature };
  }
  try {
    const { StellarWalletsKit } = await import("@creit-tech/stellar-wallets-kit");
    const { signedMessage } = await StellarWalletsKit.signMessage(message, { networkPassphrase, address });
    if (signedMessage) return { ok: true, signature: signedMessage };
  } catch (e) {
    // The kit answers code -3 for a wallet that cannot sign a message. The text of the wallet is not ours.
    const raw = e as { code?: unknown; message?: unknown } | null;
    if (raw?.code === -3 && typeof raw.message === "string" && /support/i.test(raw.message)) {
      return { ok: false, text: claim ? referralText.cannotSignMessage : referralText.cannotSignMessageLink };
    }
  }
  return { ok: false, text: claim ? referralText.noSignature : referralText.noSignatureLink };
}

/**
 * Accepts the invitation of a code for a wallet. The invite service gives the text, the wallet
 * signs it, and the service keeps the signature as the proof. Returns the text of the problem
 * when the invitation is not accepted. It never throws, because a deposit waits for its answer.
 */
export async function acceptInvitation(
  contractId: string,
  address: string,
  code: string
): Promise<{ ok: true } | { ok: false; text: string }> {
  try {
    const asked = await fetchReferralMessage(contractId, address, code);
    if (!asked.ok) return { ok: false, text: referralRefusalText(asked, "claim") };
    const expected = { kind: "claim", wallet: address, vault: contractId, code } as const;
    const signed = await signReferralText(asked.data.message, expected, address);
    if (!signed.ok) return signed;
    const sent = await postReferralClaim({
      vault: contractId,
      address,
      code,
      issuedAt: asked.data.issuedAt,
      signature: signed.signature,
    });
    if (!sent.ok) return { ok: false, text: referralRefusalText(sent, "claim") };
    return { ok: true };
  } catch {
    return { ok: false, text: inviteStepText.failed };
  }
}
