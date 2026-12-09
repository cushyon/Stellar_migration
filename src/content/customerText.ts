export const pageTitleText = {
  testnet: "Cushion (testnet)",
  mainnet: "Cushion",
};

export const pageDescriptionText =
  "Cushion on Stellar: a vault for XLM with a floor. The floor is a target, not a guarantee.";

export const headerText = {
  logoAlt: "Cushion logo",
  connect: "Connect wallet",
  disconnect: "Disconnect wallet",
};

export const footerText = {
  logoAlt: "Cushion logo",
  community: "Join the community",
  onX: "Cushion on X",
  onTelegram: "Cushion on Telegram",
  resources: "Resources",
  documentation: "Documentation",
  github: "GitHub",
  company: "Company",
  contact: "Contact us",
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
    name: "Cushion XLM Vault",
    description:
      "Hold XLM with a floor. As the price falls, the strategy moves part of the vault into USDC to keep the value of each share above the floor. The floor is a target, not a guarantee.",
  },
};

export const auditText = {
  // The short form shows under the vault name. The full sentence is one click away, in the list of risks.
  short: "No independent audit yet",
  notAudited: "This contract has not had an independent security audit yet.",
  faultRisk: "A fault in its code could cause a loss of funds.",
};

export const depositLimitText = {
  cap: (cap: string, symbol: string) => `Launch phase limit: ${cap} ${symbol} in the vault`,
  room: (roomLeft: string, symbol: string) => `Room for ${roomLeft} ${symbol} more`,
};

export const riskNoticeText = {
  title: "Before you deposit",
  // Each risk has a short title that states the fact, and a detail that opens on a click.
  loss: {
    title: "You can lose money",
    detail: (safeSymbol: string) =>
      `The strategy aims to limit losses, measured in ${safeSymbol}. It cannot remove them.`,
  },
  floorTarget: {
    title: "The floor is not a guarantee",
    detail:
      "The floor is a target that the strategy defends by trading. A fast price move between two trades, a failed trade, a pause or a price feed problem can leave the value of a share under the floor.",
  },
  floorMeaning: {
    title: "Your deposit does not set the floor",
    detail: (safeSymbol: string) =>
      `The floor applies to the value of one share in ${safeSymbol} since the start of the current epoch. It is not a percentage of the amount that you deposit.`,
  },
  priceWait: {
    title: "Withdrawals can be unavailable",
    detail: "Deposits and withdrawals may be unavailable while the vault cannot read a reliable price.",
  },
  safeAssetFall: {
    title: (safeSymbol: string) => `${safeSymbol} itself can lose value`,
    detail: (safeSymbol: string) =>
      `The floor is measured in ${safeSymbol}, so it does not cover a fall in the value of ${safeSymbol} itself.`,
  },
  fees: {
    title: "The vault charges fees",
    detail: (mgmtPct: string, perfPct: string, symbol: string) =>
      `${mgmtPct}% of the vault value per year, and ${perfPct}% of gains above the previous high, measured in ${symbol}.`,
  },
  perfFeeInXlm: (symbol: string, safeSymbol: string) =>
    `When ${symbol} falls while the vault holds ${safeSymbol}, the vault counts a gain in ${symbol}, so a performance fee can apply even if the value in US dollars is lower.`,
  audit: {
    title: "No independent audit yet",
  },
  teamPowers: {
    title: "The team can change the settings",
    detail: (canUpdateCode: boolean) =>
      canUpdateCode
        ? "The Cushion team can pause the vault, change its settings and update its code."
        : "The Cushion team can pause the vault and change its settings.",
  },
};

export const vaultDetailsText = {
  title: "Vault details",
  feesHow: "How the fees work",
  // The label of a row. The value shows beside it.
  contract: "Vault contract",
  copy: "Copy",
  copied: "Copied",
  explorer: "View on Stellar Expert",
  mgmtFee: "Management fee",
  mgmtFeeValue: (pct: string) => `${pct}% of the vault value per year`,
  perfFee: "Performance fee",
  perfFeeValue: (pct: string, symbol: string) =>
    `${pct}% of gains above the previous high, measured in ${symbol}`,
  feesByShares:
    "The management fee and the performance fee are paid by creating new shares, which lowers the value of every share slightly.",
  perfFeeInXlm: (symbol: string, safeSymbol: string) =>
    `The performance fee looks at the share price in ${symbol}. When ${symbol} falls while the vault holds ${safeSymbol}, the vault counts a gain in ${symbol}, so a performance fee can apply even if the value in US dollars is lower.`,
  feesAlways: "Fees apply in every state of the vault, also when the strategy has stopped.",
  ratesChange: "The team can change the rates.",
  floor: "Floor",
  floorValue: (pct: string) => `${pct}% of the share value at the start of an epoch`,
  lockin: "Lock-in step",
  lockinValue: (pct: string) => `${pct}% of that start value`,
};

export const vaultPageText = {
  vaultTab: "Vault Performance",
  userTab: "Your Performance",
  notFoundTitle: "We could not find this vault",
  notFoundBody:
    "This link does not match a Cushion vault. Please check the link, or open the vault with the button below.",
  notFoundBodyNoVault: "This link does not match a Cushion vault. Please check the link.",
  openVault: "Open the Cushion vault",
};

export const testnetFaucetText = {
  noXlm: "This wallet holds no XLM on the Stellar test network yet.",
  busy: "Asking Friendbot...",
  button: "Get test XLM from Friendbot",
  noAnswer: "Friendbot did not answer. Please try again in a moment.",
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

export const timeAgoText = {
  justNow: "just now",
  minutes: (n: number) => `${n} min ago`,
  hours: (n: number) => `${n} h ago`,
  days: (n: number) => `${n} d ago`,
};

export const vaultStatText = {
  returnLabel: "Return since launch",
  returnUnit: (symbol: string) => `in ${symbol}`,
  returnHover: (symbol: string, safeSymbol: string) =>
    `The change in the value of one share since the vault started, measured in ${symbol}. The floor is measured in ${safeSymbol}. When ${symbol} falls while the vault holds ${safeSymbol}, this figure can go up even if the dollar value of a share goes down.`,
  tvlLabel: "TVL",
  lastTradeLabel: "Last rebalance",
  lastTradeMinutes: "min ago",
  lastTradeHours: "h ago",
  lastTradeDays: "d ago",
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

export const allocationText = {
  title: "Allocation",
  source: "From the balances of the vault onchain",
  stopped: (symbol: string) => `The strategy has stopped. It no longer buys ${symbol}.`,
  risky: (symbol: string) => `Risky asset (${symbol})`,
  safe: (safeSymbol: string) => `Safe asset (${safeSymbol})`,
  riskyAmount: (amount: string, symbol: string) => `${amount} ${symbol}`,
  safeValue: (amount: string, symbol: string) => `worth ${amount} ${symbol}`,
  // The floor meter: the floor and the cushion over it make the share value.
  floorTitle: "Floor",
  floorUnit: "In % of the share value at the start of this epoch",
  floorLegend: "Floor",
  cushionLegend: "Cushion over the floor",
  valueLegend: "Share value now",
  floorNotActive: "The floor is not active.",
};

export const strategyActivityText = {
  title: "Strategy activity",
  buy: (symbol: string, safeSymbol: string) => `Buy ${symbol} with ${safeSymbol}`,
  sell: (symbol: string, safeSymbol: string) => `Sell ${symbol} for ${safeSymbol}`,
  hold: "Hold",
  lastCheck: (time: string) => `The strategy last checked the vault ${time}.`,
  noTrade: "No trade yet.",
  notAvailable: "The activity is not available right now.",
  swap: (paid: string, received: string) => `Swap ${paid} for ${received}`,
  recordStop: "Record the stop",
  executed: "executed onchain",
  // The two amounts of one trade, e.g. "1.36 USDC for 11.20 XLM".
  amounts: (paid: string, received: string) => `${paid} for ${received}`,
  unknownToken: (units: string, token: string) => `${units} units of the token ${token}`,
  headAmounts: "Amounts",
  showOlder: "Show older",
  olderUnavailable: "The older rows are not available right now. Please try again in a moment.",
  headWhen: "When",
  headAction: "Action",
  headResult: "Result",
};

// The list of changes of the vault, from its onchain events. A short title on each row.
export const vaultChangeText = {
  title: "Vault changes",
  what: "What this list shows",
  whatV4:
    "Each change to the code, the settings, the roles and the state of the vault leaves a record onchain. This list shows them, newest first.",
  whatV3:
    "On this version of the vault, only a pause and its end leave a record onchain. This list shows them, newest first.",
  empty: "No change is recorded in this list yet.",
  notAvailable: "The list of changes is not available right now.",
  lastUpdate: (date: string) => `Last code update: ${date}`,
  lockedOn: (date: string) => `Code locked on ${date}`,
  codeUpdated: "Code updated",
  codeHash: (hash: string) => `New code hash: ${hash}`,
  codeLocked: "Code locked",
  codeLockedDetail: "The code of this contract can no longer be changed.",
  created: "Vault created with its first settings",
  settingsChanged: "Settings changed",
  settingsGeneral: "Open the transaction to see the new values.",
  settingsSame: "The new settings have the same values as before.",
  settingFromTo: (name: string, from: string, to: string) => `${name} from ${from} to ${to}`,
  settingChanged: (name: string) => `${name} changed`,
  otherSetting: "another setting changed",
  seconds: (n: string) => `${n} seconds`,
  // One name for each setting of the vault.
  settings: {
    floor: "floor",
    lockin: "lock-in step",
    mgmtFee: "management fee",
    perfFee: "performance fee",
    entryFee: "entry fee",
    maxTrade: "maximum trade size",
    cooldown: "minimum time between trades",
    slippage: "slippage limit",
    deviation: "price deviation limit",
    staleness: "maximum age of a price",
    assets: "allowed assets",
    venues: "trading venues",
    priceFeed: "price feed",
    priceSymbols: "price feed symbols",
    safeAsset: "safe asset",
    restartDelay: "wait before a restart",
    shareDecimals: "share decimals",
  },
  roles: {
    admin: "admin",
    operator: "operator",
    guardian: "guardian",
    fee_recipient: "fee recipient",
  } as Record<string, string>,
  otherRole: "a role",
  roleChanged: "Role changed",
  roleSet: "Role set",
  roleFromTo: (role: string, from: string, to: string) => `${role}: from ${from} to ${to}`,
  roleTo: (role: string, to: string) => `${role}: ${to}`,
  adminProposed: "New admin proposed",
  adminProposedDetail: (pending: string) => `${pending}. The change takes effect when that account accepts it.`,
  adminProposalCleared: "Admin proposal withdrawn",
  epochStarted: "Epoch started",
  epochStopped: "Strategy stopped at the floor",
  epochEnded: "Epoch ended: all shares were withdrawn",
  epochChanged: "Epoch changed",
  capSet: "Deposit limit set",
  capChanged: "Deposit limit changed",
  capFromTo: (from: string, to: string) => `From ${from} to ${to}`,
  paused: "Vault paused",
  unpaused: "Vault unpaused",
  other: (type: string) => `Other onchain event (${type})`,
};

export const chartText = {
  tvl: { label: "TVL", info: "The total value of the vault, measured in XLM." },
  sharePrice: {
    label: "Share price",
    info: "The value of one share, measured in XLM. The line starts at 1.0000 on the first day of the period that you select.",
  },
  roi: { label: "ROI (XLM)", info: "Return over the period that you select, measured in XLM." },
  usdRoi: {
    label: "ROI (USD)",
    info: "Return over the period that you select, valued in US dollars: the share value multiplied by the XLM price of the Reflector oracle. It shows the result of the strategy and the move of XLM together.",
  },
  periods: { "7d": "7d", "30d": "30d", "90d": "90d", all: "all" },
  infoMark: "i",
  noHistory: "No history yet",
  noUsdBase: "The XLM price in US dollars is not available for the start of this period.",
  positionTitle: (symbol: string) => `Value of your position, in ${symbol}`,
  connectForHistory: "Connect your wallet to see your history",
};

export const referralText = {
  title: "Invite",
  connect: "Connect your wallet to get your invite link.",
  // The reward rules open on a click (REF-3 with "may receive", and REF-24 with no schedule).
  howItWorks: "How invite rewards work",
  shareLine: (sharePct: string) =>
    `When someone you invite pays a performance fee, you may receive ${sharePct}% of that fee in vault shares. Their own fees do not change.`,
  payoutLine:
    "The Cushion team checks each reward and then sends it, in vault shares. This step is manual, so a reward can stay pending for some time.",
  arrivedBefore: "You arrived with the invite code",
  arrivedAfter:
    ". Confirm it with a signature before your first deposit. A wallet can confirm one invitation only, and it cannot change it later.",
  holderBefore: "The invite code",
  holderAfter:
    " cannot apply to this wallet, because it already holds shares of the vault. An invitation works only for a wallet that holds no shares yet.",
  signatureNote:
    "The signature costs nothing and sends no transaction. It only proves that this wallet accepts the invitation.",
  confirm: "Confirm the invitation",
  waitingForWallet: "Waiting for the wallet...",
  invitedBefore: "You were invited with the code",
  invitedLinked: ", and your first deposit is linked to it.",
  invitedEnd: ".",
  linkLabel: "Your invite link",
  createText:
    "Your invite link belongs to your wallet. To create it, we ask you to sign a message. Signing is free and sends no transaction.",
  createButton: "Create my invite link",
  linkUnavailable: "Invite links are not available right now. Please come back later.",
  copy: "Copy",
  copied: "Copied",
  invited: "Invited",
  rewardsWaiting: "Rewards waiting for payout",
  rewardsPaid: "Rewards paid",
  shares: (amount: string) => `${amount} shares`,
  rewardsTitle: "Rewards",
  statusPaid: "Paid",
  viewPayout: "View payout",
  statusPending: "Waiting for payout",
  serviceDown:
    "The invite service is not available right now. Please try again later. Your position, deposits and withdrawals do not depend on it.",
  // Error lines of a confirmation or of a new invite link, from the refusal code of the service.
  claimExpired: "This confirmation took too long to reach us. Please confirm the invitation again.",
  linkExpired: "This signature took too long to reach us. Please create your invite link again.",
  signatureInvalid:
    "We could not match this signature to your wallet. Please check that the right wallet is connected, then try again.",
  codeUnknown: "We do not recognize this invite code. Please check the link that you received.",
  selfReferral: "You cannot use your own invite code.",
  alreadyHolder:
    "This wallet already holds shares of the vault. An invitation works only for a wallet that holds no shares yet.",
  vaultMismatch: "This invite link belongs to another vault. Please open your invite link again.",
  requestInvalid: "Some information is missing from this request. Please refresh the page and try again.",
  rateLimited: "We received too many requests from your connection. Please wait a moment, then try again.",
  networkCheckFailed: "We could not check your wallet on the network just now. Please try again in a moment.",
  notFound: "We could not find what you asked for.",
  ourSide: "Something went wrong on our side. Your funds are not affected. Please try again in a moment.",
  noSignature: "The wallet did not return a signature, so the invitation is not confirmed yet. You can try again.",
  noSignatureLink: "The wallet did not return a signature, so your invite link is not created yet. You can try again.",
  cannotSignMessage:
    "This wallet cannot sign a message, so it cannot confirm an invitation. Please connect another wallet to use an invite code.",
  cannotSignMessageLink:
    "This wallet cannot sign a message, so it cannot create an invite link. Please connect another wallet to create one.",
  messageMismatch:
    "The text to sign did not match this wallet, this vault or this network, so we did not ask your wallet to sign it. Please refresh the page and try again.",
};

export const transferFormText = {
  depositTab: "Deposit",
  withdrawTab: "Withdraw",
  connect: "Connect wallet",
  amountPlaceholder: "0.0",
  depositIntro: "You deposit XLM and receive vault shares.",
  withdrawIntro: "You give back shares and receive XLM.",
  amountLabel: "Amount",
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
  depositsClosedSeeNotice: "Deposits are closed right now. The notice above explains why.",
  withdrawalsWait: "Withdrawals wait for the price feed. The notice above explains why.",
  reviewDeposit: "Review deposit",
  reviewWithdraw: "Review withdrawal",
  withdrawAll: "Withdraw all",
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
  trustlineMissing: (safeSymbol: string) =>
    `This wallet cannot receive ${safeSymbol} yet. Please add ${safeSymbol} to your wallet in step 1, then withdraw.`,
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
    dry_run: "test run, nothing sent",
    not_sent: "not sent, the network was busy",
    expired: "expired before the network applied it",
  } as Record<string, string>,
  // A status that the app does not know yet. The word of the service never shows.
  otherStatus: "result not known",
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
  // The label of a figure. The figure shows beside it.
  youSend: "You send",
  sharesReceived: "You receive (estimate)",
  youReceive: "You receive",
  sharesGivenBack: "You give back (estimate)",
  sharesUnit: "shares",
  networkFee: "Network fee (maximum)",
  feeNote:
    "This fee goes to the Stellar network, not to Cushion. You are never charged more than this amount.",
  depositNote:
    "The number of shares is final when the network confirms the deposit. It can differ a little from this estimate.",
  network: "Network",
  vaultContract: "Vault contract",
  contractCheck:
    "This transaction calls this contract. If your wallet shows a contract id, it must be this one.",
  continue: "Continue in wallet",
  back: "Back",
  refreshed:
    "Some time has passed, so we prepared the transaction again with fresh figures. Please check them, then continue.",
  // Withdraw all and the exit in two assets.
  allSharesGivenBack: "You give back all your shares",
  sharesGivenBackExact: "You give back",
  receiveEstimate: "You receive (estimate)",
  redeemAllNote: (symbol: string) => `The ${symbol} amount is final when the network confirms the withdrawal.`,
  inKindNote:
    "The two amounts are final when the network confirms the withdrawal. They depend on the price and on what the vault holds at that moment.",
  inKindNoSwap: (safeSymbol: string, symbol: string) =>
    `The ${safeSymbol} arrives in your wallet as ${safeSymbol}. The vault does not convert it to ${symbol}.`,
  stepTwo: "Step 2 of 2: withdraw",
};

// The notices over the form, one for each vault state. A short title at rest, the detail on a click.
export const vaultStateText = {
  priceFeedAll: {
    title: "Price feed unavailable",
    detail:
      "The vault cannot read a reliable price right now. Until the price feed is back, deposits and withdrawals do not go through. Your shares are unchanged.",
  },
  stopped: {
    title: "The strategy has stopped",
    detail:
      "The strategy has stopped, because the value of a share reached the floor. The vault is closed to new deposits, and the strategy no longer buys XLM.",
    exit: (safeSymbol: string) =>
      `You can withdraw your part of everything the vault holds. The vault pays you in the assets that it holds, XLM and ${safeSymbol}, with no swap.`,
  },
  paused: {
    title: "This vault is paused",
    detail: "This vault is paused. It takes no new deposits, and the strategy does not trade during the pause.",
    exitsOpen: "The pause does not block withdrawals.",
  },
  noEpoch: {
    title: "The strategy is not running",
    detail:
      "The strategy is not running right now, so the floor is not active. The floor applies from the moment the team starts an epoch.",
    deposit: "If you deposit now, the vault keeps your deposit in XLM, with no floor, until an epoch starts.",
  },
  depositsClosedByTeam: {
    title: "Deposits are closed for now",
    detail: "The team has closed this vault to new deposits for now. Withdrawals are not affected.",
  },
  capFull: {
    title: "The deposit limit is reached",
    detail: (cap: string, symbol: string) =>
      `The vault has reached its deposit limit of ${cap} ${symbol} in value. Deposits open again when there is room. The limit does not affect withdrawals.`,
  },
  priceFeedDeposits: {
    title: "Deposits wait for a price",
    detail:
      "The vault is waiting for a reliable price before it accepts new deposits. Withdrawals are not affected. Your shares are unchanged.",
  },
  indexerDown: {
    title: "History not available right now",
    detail:
      "History and performance figures are not available right now. Your position, deposits and withdrawals do not depend on these figures.",
  },
};

export const exitInKindText = {
  // The box in the withdraw tab. Short lines at rest; the reasons open on a click.
  title: "Withdraw everything now",
  titleStopped: "Withdraw your part of everything",
  vaultHolds: (vaultHeld: string, symbol: string, safeSymbol: string) =>
    `The vault holds ${vaultHeld} ${symbol} right now. The rest is in ${safeSymbol}.`,
  stoppedLine: "The vault pays your part of each asset that it holds.",
  receiveLabel: "You would receive about",
  why: "Why two assets",
  whyShort: (value: string, vaultHeld: string, payout: string, symbol: string, safeSymbol: string) =>
    `Your position is worth about ${value} ${symbol}. The vault holds ${vaultHeld} ${symbol} right now and keeps the rest in ${safeSymbol}. You can still withdraw everything now: you would receive about ${payout}.`,
  whyStopped: (payout: string) =>
    `The strategy has stopped, so the vault pays each holder their part of everything it holds. For your position, that is about ${payout} right now.`,
  baseOnly: (available: string, symbol: string) =>
    `If you prefer ${symbol} only, you can withdraw up to ${available} ${symbol} now. The rest of your position stays in the vault as shares. You can withdraw more ${symbol} later if the vault holds more.`,
  button: (symbol: string, safeSymbol: string) => `Withdraw everything in ${symbol} and ${safeSymbol}`,
  trustlineFirst: (safeSymbol: string) => `First, your wallet must accept ${safeSymbol}. That takes one more signature.`,
  notAuthorized: (safeSymbol: string) =>
    `The issuer of ${safeSymbol} does not allow this wallet to hold ${safeSymbol} right now, so the vault cannot pay that part. For the ${safeSymbol} part, please contact the issuer of ${safeSymbol}.`,
  // Joins the amounts of a payout, e.g. "12.50 XLM and 3.20 USDC".
  amount: (amount: string, symbol: string) => `${amount} ${symbol}`,
  and: " and ",
};

export const trustlineText = {
  title: (safeSymbol: string) => `Step 1 of 2: add ${safeSymbol} to your wallet`,
  lead: (safeSymbol: string) => `Your wallet must accept ${safeSymbol} before the vault can pay it.`,
  why: "Why this step",
  whyDetail: (safeSymbol: string, reserve: string) =>
    `This withdrawal is paid partly or fully in ${safeSymbol}. A Stellar wallet must accept an asset before it can receive it, so this first step adds ${safeSymbol} to your wallet. It is a separate transaction that you sign once. It costs only the network fee. Stellar then keeps ${reserve} XLM of your balance in reserve for as long as ${safeSymbol} stays in your wallet's list of assets.`,
  // Labels of the rows. The value shows beside each one.
  issuer: "Issued by",
  reserve: "Kept in reserve",
  button: (safeSymbol: string) => `Add ${safeSymbol} to my wallet`,
  done: (safeSymbol: string) => `Done. Your wallet can now receive ${safeSymbol}.`,
  lowReserve: (needed: string, safeSymbol: string) =>
    `Your wallet needs ${needed} XLM more before it can add ${safeSymbol}. Stellar keeps a small reserve for each asset in a wallet's list.`,
  lowReserveWithdrawFirst: (available: string, symbol: string) =>
    `You can withdraw ${available} ${symbol} first, then come back to this step.`,
  lowReserveRefused: (safeSymbol: string) =>
    `Your wallet does not have enough XLM to add ${safeSymbol}. Stellar keeps a small reserve for each asset in a wallet's list. Only the network fee was charged.`,
  tooManyEntries:
    "This wallet cannot add another asset, because it has reached the Stellar limit for one account. Please remove an asset or an offer that you no longer use, then try again.",
  failed: (safeSymbol: string) =>
    `The network did not add ${safeSymbol} to your wallet. Only the network fee was charged. You can try again.`,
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
  // payout: the amounts joined, e.g. "12.50 XLM and 3.20 USDC".
  inKindConfirmed: (payout: string) => `Confirmed onchain. You received ${payout}.`,
  confirmed: "Confirmed onchain.",
  viewTransaction: "View transaction",
  staleState:
    "Something changed onchain after you signed, most often a new price, so the network did not apply this transaction. Only the network fee was charged. Please sign once more.",
  noSignature: "The wallet did not return a signature, so nothing was sent. You can try again.",
};
