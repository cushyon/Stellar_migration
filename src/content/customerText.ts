export const pageTitleText = {
  testnet: "Cushion (testnet)",
  mainnet: "Cushion",
};

export const headerText = {
  logoAlt: "Cushion logo",
};

export const networkBadgeText = {
  testnet: {
    label: "Testnet",
    hover: "This is the Stellar test network. Testnet tokens have no real value.",
  },
  mainnet: {
    label: "Mainnet",
    hover: "This is the Stellar public network. Deposits here are real funds.",
  },
};

export const configErrorText = {
  title: "Cushion cannot load right now",
  body: "Part of the configuration of this page is missing, or it does not match the Stellar network. The problem is on our side. It does not change your wallet or your position in the vault. Please come back later.",
};

export const vaultText = {
  cushion: {
    name: "XLM Capital Protected",
    description: "60% capital guarantee and profit lock-in",
  },
};

export const testnetFaucetText = {
  noXlm: "This wallet holds no XLM on the Stellar test network yet.",
  busy: "Asking Friendbot...",
  button: "Get 10,000 test XLM from Friendbot",
};

export const walletText = {
  otherNetwork: (network: string) =>
    `Your wallet is set to another Stellar network. Please switch it to ${network}, then try again.`,
  unusableSignature: (shortAddress: string) =>
    `This signature could not be used, so no transaction took place and no fee was charged. This usually means that the wallet is on another network, or on another account than ${shortAddress}. Please check both, then try again.`,
};

export const readText = {
  notAvailable: "Not available right now",
  loading: "Loading...",
};

export const vaultStatText = {
  tvlHover: (safeSymbol: string) =>
    `The total value of the vault, measured in XLM. The ${safeSymbol} part is counted at the oracle price.`,
  floorLabel: "Floor",
  floorCaption: "of the share value at the start of this epoch",
  floorNotActive: "Not active",
  floorHover: (safeSymbol: string, floorPct: string, lockinPct: string | null) =>
    [
      `The value of one share is measured in ${safeSymbol}. When an epoch starts, the floor is set at ${floorPct}% of the share value.`,
      lockinPct
        ? `It moves up by ${lockinPct}% of that start value each time the share value sets a new high that clears one more step, and it never moves down during an epoch.`
        : null,
      "The floor is a target, not a guarantee.",
    ]
      .filter(Boolean)
      .join(" "),
};

export const positionText = {
  title: "Your Position",
  deposited: "Net deposited",
  depositedHover:
    "Your deposits minus your withdrawals through this vault, in XLM. Shares that you received or sent as a transfer are not counted.",
  currentValue: "Current Value",
  pnl: "Profit or loss (in XLM)",
  pnlPct: "Profit or loss (%)",
  pnlHover: (safeSymbol: string) =>
    `The current value minus the net amount deposited, both in XLM. The floor is measured in ${safeSymbol}: this figure can be positive in XLM while the dollar value of your position is lower.`,
  shares: "Shares",
  connect: "Connect your wallet to see your position.",
  valueWaitsForFeed: (shares: string) =>
    `Your shares: ${shares}. Their value is not available until the price feed is back.`,
};

export const transferFormText = {
  depositIntro:
    "Deposit XLM and receive vault shares. The share price at the moment the network confirms your deposit sets the number of shares.",
  withdrawIntro:
    "Withdraw to your wallet. You sign the withdrawal, and the vault contract pays you directly.",
  withdrawIntroLimit: "The amounts that you can withdraw right now show below.",
  maxDeposit: (max: string, symbol: string) => `Max: ${max} ${symbol}`,
  withdrawLimit: (available: string, symbol: string) =>
    `You can withdraw up to ${available} ${symbol} right now.`,
  withdrawLimitNotAvailable: "The amount that you can withdraw is not available right now.",
  walletBalance: (balance: string, symbol: string) => `In your wallet: ${balance} ${symbol}`,
  walletBalanceNotAvailable: "Your wallet balance is not available right now.",
  notEnoughXlm: (reserve: string, fee: string, max: string) =>
    `Not enough XLM for this deposit. Stellar requires this wallet to keep ${reserve} XLM, and the network fee can reach ${fee} XLM. You can deposit up to ${max} XLM.`,
  depositLimit: (roomLeft: string, symbol: string) =>
    `You can deposit up to ${roomLeft} ${symbol} right now, because the vault has a deposit limit.`,
  depositsClosed: "Deposits are closed right now.",
  reviewDeposit: "Review deposit",
  reviewWithdraw: "Review withdrawal",
  noAccountMainnet:
    "This wallet has no XLM on the Stellar public network yet. Send some XLM to it first, then come back to deposit.",
};

export const contractErrorText = {
  invalidAmount: "The vault did not accept this amount. Please check it and try again.",
  overPosition: "This is more than your position holds. Please lower the amount.",
  priceFeed:
    "The vault cannot read a reliable price right now, so it cannot process this request. Your position is unchanged. Please try again later.",
  noPriceHistory:
    "The vault does not have enough recent prices to accept a deposit right now. Withdrawals are not affected. Please try again a little later.",
  floorReached:
    "The vault takes no new deposits right now, because the value of a share has reached the floor.",
  depositCap: (roomLeft: string | null, symbol: string) =>
    roomLeft
      ? `This deposit would take the vault over its limit. You can deposit up to ${roomLeft} ${symbol} right now.`
      : "This deposit would take the vault over its limit.",
  paused:
    "The vault is paused and takes no deposits for now. The pause does not block withdrawals.",
  vaultShortOfXlm: (available: string | null, symbol: string) =>
    available
      ? `The vault does not hold enough ${symbol} to pay this amount right now. You can withdraw ${available} ${symbol} or less.`
      : `The vault does not hold enough ${symbol} to pay this amount right now.`,
  walletShortOfXlm:
    "This wallet does not have enough spendable XLM for this deposit. Stellar requires each wallet to keep a minimum balance.",
  feeCharged: "The network fee for this attempt was still charged.",
  unknownBeforeSigning: (reason: string | null) =>
    reason
      ? `The network refused this request and we could not identify the reason (${reason}). Nothing was sent. Please try again.`
      : "The network refused this request and we could not identify the reason. Nothing was sent. Please try again.",
  unknownInLedger: (reason: string | null) =>
    reason
      ? `The network did not apply this transaction and we could not identify the reason (${reason}). Only the network fee was charged.`
      : "The network did not apply this transaction and we could not identify the reason. Only the network fee was charged.",
  rpcUnreachable:
    "We could not reach the Stellar network to prepare this transaction. Nothing was sent. Please try again in a moment.",
};

export const errorOriginText = {
  vault: "vault",
  asset: (symbol: string | null) => (symbol ? `${symbol} contract` : "asset contract"),
  adapter: "trading adapter",
  venue: "trading venue",
  contract: (shortId: string | null) => (shortId ? `contract ${shortId}` : "contract"),
  reason: (origin: string, code: string | number) => `${origin} error ${code}`,
  codeOnly: (code: number) => `error ${code}`,
};

export const submissionErrorText = {
  badSequence:
    "The network did not accept this transaction, and no fee was charged. This usually means that your wallet sent another transaction a moment ago. Please try again.",
  feeTooLow: "The network is busy and did not accept the fee. No fee was charged. Please try again.",
  expired:
    "The network did not confirm this transaction before it expired. Nothing was taken from your wallet. You can try again.",
  walletShortOfFee:
    "This wallet does not have enough spendable XLM to pay the network fee. Stellar requires each wallet to keep a minimum balance. The network did not accept this transaction, and no fee was charged.",
  other: (code: string | null) =>
    code
      ? `The network did not accept this transaction (${code}), so nothing changed and no fee was charged. Please try again.`
      : "The network did not accept this transaction, so nothing changed and no fee was charged. Please try again.",
};

export const keeperRunText = {
  status: {
    submitted: "executed onchain",
    rejected: "refused",
    unknown: "sent, not confirmed",
    skipped: "no trade",
  } as Record<string, string>,
  withReason: (status: string, reason: string) => `${status}: ${reason}`,
  refusedByVenue: (code: number) => `refused by the trading venue (error ${code})`,
  viewTransaction: "View transaction",
};

export const keeperErrorText = {
  vault: {
    20: "caller is not the operator",
    21: "asset not on the allowlist",
    22: "trade size not allowed",
    23: "too soon after the last trade",
    24: "output under the minimum that the keeper asked for",
    26: "wrong nonce",
    27: "deadline passed",
    28: "would leave the share value under the floor",
    29: "venue not on the allowlist",
    30: "calculation overflow",
    40: "price feed too old",
    41: "price too far from its recent average",
    42: "no price available",
    43: "output too far under the oracle price",
    44: "the strategy has stopped at the floor",
    45: "no epoch started",
    51: "not enough recent prices",
    1000: "vault is paused",
  } as Record<number, string>,
  asset: {
    10: "not enough balance for the trade",
  } as Record<number, string>,
  adapter: {
    7001: "trade amount not valid",
    7002: "same asset on both sides of the trade",
    7003: "asset not in the trading pool",
  } as Record<number, string>,
  unknown: (reason: string) => `unknown reason (${reason})`,
};

export const networkNameText = {
  testnet: "Stellar testnet",
  mainnet: "Stellar mainnet",
};

export const amountText = {
  notNumber: "Please enter an amount, for example 25 or 25.5.",
  tooManyDecimals: (symbol: string, decimals: number) =>
    `${symbol} amounts have ${decimals} decimals at most.`,
  zero: "Please enter an amount above zero.",
};

export const txPreviewText = {
  depositTitle: "Check your deposit",
  withdrawTitle: "Check your withdrawal",
  youSend: (amount: string, symbol: string) => `You send: ${amount} ${symbol}`,
  sharesReceived: (shares: string) => `You receive (estimate): ${shares} shares`,
  youReceive: (amount: string, symbol: string) => `You receive: ${amount} ${symbol}`,
  sharesGivenBack: (shares: string) => `Shares you give back (estimate): ${shares}`,
  networkFee: (fee: string) => `Network fee (maximum): ${fee} XLM`,
  feeHover:
    "This fee goes to the Stellar network, not to Cushion. You are never charged more than this amount.",
  depositNote:
    "The number of shares is final when the network confirms the deposit. It can differ a little from this estimate.",
  network: (name: string) => `Network: ${name}`,
  vaultContract: (contractId: string) => `Vault contract: ${contractId}`,
  contractCheck: (contractShort: string) =>
    `This transaction calls the vault contract ${contractShort}. If your wallet shows a contract id, it must be this one.`,
  continue: "Continue in wallet",
  back: "Back",
  refreshed:
    "Some time has passed, so we prepared the transaction again with fresh figures. Please check them, then continue.",
};

export const txStatusText = {
  signing: "Waiting for your signature in the wallet",
  sending: "Sending to the network",
  confirming: "Waiting for the network to confirm",
  resending:
    "The network is busy. We are sending your transaction again. You do not need to sign again.",
  connectionLost:
    "We lost the connection before the network confirmed your transaction. It can still go through. Please open the link below before you try again, so that you do not send it twice.",
  resultUnknown:
    "We could not reach the Stellar network to learn the result of this transaction. Please open the link below to see whether it went through before you try again, so that you do not send it twice.",
  depositConfirmed: (shares: string) => `Confirmed onchain. You received ${shares} shares.`,
  withdrawConfirmed: (amount: string, symbol: string) =>
    `Confirmed onchain. You received ${amount} ${symbol}.`,
  confirmed: "Confirmed onchain.",
  viewTransaction: "View transaction",
  staleState:
    "Something changed onchain after you signed, most often a new price, so the network did not apply this transaction. Only the network fee was charged. Please sign once more.",
  noSignature: "The wallet did not return a signature, so nothing was sent. You can try again.",
};
