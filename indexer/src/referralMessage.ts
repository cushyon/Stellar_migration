import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";

/// The texts that a wallet signs for the referral, and their signature check.
/// The server builds each text from the fields again, so a client cannot change a word.
/// Each text is ASCII, the lines are joined with "\n", and there is no final newline.

export type MessageNetwork = "testnet" | "mainnet";

export interface MessageSettings {
  /// The host of the web app, as app.example.org.
  appDomain: string;
  network: MessageNetwork;
}

/// A signed text is refused when its time is further away than this.
export const MESSAGE_WINDOW_SECONDS = 900;

const SEP53_PREFIX = "Stellar Signed Message:\n";

export function networkName(network: MessageNetwork): string {
  return network === "mainnet" ? "Stellar Mainnet" : "Stellar Testnet";
}

/// UTC time with whole seconds, as 2026-12-09T12:00:00Z.
export function isoSeconds(issuedAt: number): string {
  return new Date(issuedAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/// The text that a referee signs to accept an invitation (REF-22).
export function claimMessage(
  input: { code: string; referee: string; vault: string; issuedAt: number },
  settings: MessageSettings
): string {
  return [
    "Cushion invitation",
    "",
    `I accept the invitation with the code ${input.code}.`,
    "The person who invited me may receive a part of the performance fee that I pay in this vault. My own fees do not change.",
    "Cushion lists this invitation in a public log, with my wallet address and this code.",
    "",
    "Signing this message is free. It sends no transaction and it cannot move my funds.",
    "",
    `App: ${settings.appDomain}`,
    `Network: ${networkName(settings.network)}`,
    `Vault: ${input.vault}`,
    `Wallet: ${input.referee}`,
    `Date: ${isoSeconds(input.issuedAt)}`,
  ].join("\n");
}

/// The text that a wallet signs to create its invite link (REF-23).
export function codeMessage(input: { address: string; issuedAt: number }, settings: MessageSettings): string {
  return [
    "Cushion invite link",
    "",
    "Please create my Cushion invite link.",
    "When someone joins with my link, I may receive a part of the performance fee that they pay. Their fees do not change.",
    "Cushion lists the invitations that use my link, and their rewards, in a public log with my wallet address.",
    "",
    "Signing this message is free. It sends no transaction and it cannot move my funds.",
    "",
    `App: ${settings.appDomain}`,
    `Network: ${networkName(settings.network)}`,
    `Wallet: ${input.address}`,
    `Date: ${isoSeconds(input.issuedAt)}`,
  ].join("\n");
}

/// The claim text of before. Testnet only, until the web app signs the new text.
export function legacyClaimMessage(vault: string, referee: string, code: string, issuedAt: number): string {
  return [
    "Cushion referral",
    `I was referred by the code ${code}.`,
    `wallet: ${referee}`,
    `vault: ${vault}`,
    `issued: ${issuedAt}`,
  ].join("\n");
}

/// A signature of 64 bytes, in base64 or in hex. Null for another form.
export function decodeSignature(text: string): Buffer | null {
  const value = text.trim();
  let bytes: Buffer | null = null;
  if (/^[0-9a-fA-F]{128}$/.test(value)) bytes = Buffer.from(value, "hex");
  else if (/^[A-Za-z0-9+/]{86}==$/.test(value)) bytes = Buffer.from(value, "base64");
  return bytes?.length === 64 ? bytes : null;
}

/// SEP-53 only: the key signed SHA-256 of the prefix and the message.
export function verifySep53(address: string, message: string, signature: string): boolean {
  const bytes = decodeSignature(signature);
  if (!bytes) return false;
  try {
    return Keypair.fromPublicKey(address).verifyMessage(message, bytes);
  } catch {
    return false;
  }
}

/// The rule of before, for the text of before on testnet: SEP-53, or the message bytes as they are.
export function verifyLegacy(address: string, message: string, signatureB64: string): boolean {
  try {
    const key = Keypair.fromPublicKey(address);
    const signature = Buffer.from(signatureB64, "base64");
    const bytes = Buffer.from(message, "utf8");
    const digest = createHash("sha256")
      .update(Buffer.concat([Buffer.from(SEP53_PREFIX, "utf8"), bytes]))
      .digest();
    return key.verify(digest, signature) || key.verify(bytes, signature);
  } catch {
    return false;
  }
}

export function withinWindow(issuedAt: number, nowSeconds: number): boolean {
  return Number.isFinite(issuedAt) && Math.abs(nowSeconds - issuedAt) <= MESSAGE_WINDOW_SECONDS;
}
