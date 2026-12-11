const ZERO = BigInt(0);

/**
 * What the invite code of the link does for a wallet. A wallet accepts an invitation with a
 * signature, and only while it holds no shares. So the app asks for this signature in the flow
 * of the first deposit, with no step of its own.
 */
export type InviteState =
  | { kind: "none" }
  /** The code applies with the first deposit of the wallet. */
  | { kind: "accept"; code: string }
  /** The wallet holds shares, so the code cannot apply. */
  | { kind: "holder"; code: string }
  /** The shares or the invite service gave no answer, so the app cannot ask for the signature. */
  | { kind: "unknown"; code: string };

/** What the invite service knows about the wallet. */
export interface InviteServiceFacts {
  /** The code of the invite link of the wallet itself, or null. */
  ownCode: string | null;
  /** The code that the wallet accepted before, or null. */
  acceptedCode: string | null;
}

export function inviteState(input: {
  /** The code of the link, or null. */
  code: string | null;
  /** The shares of the wallet, read onchain. Null: the read gave no answer. */
  shares: bigint | null;
  /** Null: the invite service gave no answer. */
  service: InviteServiceFacts | null;
}): InviteState {
  const { code, shares, service } = input;
  if (!code) return { kind: "none" };
  // An accepted invitation stays, and a wallet cannot use its own code.
  if (service && (service.acceptedCode != null || service.ownCode === code)) return { kind: "none" };
  if (shares != null && shares > ZERO) {
    // With no answer of the service, the wallet can have accepted this code before.
    return service ? { kind: "holder", code } : { kind: "none" };
  }
  if (shares == null || !service) return { kind: "unknown", code };
  return { kind: "accept", code };
}
