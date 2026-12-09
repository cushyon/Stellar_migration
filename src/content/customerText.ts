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
  noXlm: "This wallet holds no XLM on Stellar testnet yet.",
  busy: "Asking Friendbot...",
  button: "Get 10,000 test XLM from Friendbot",
};

export const walletText = {
  otherNetwork: (network: string) =>
    `Your wallet is set to another Stellar network. Please switch it to ${network}, then try again.`,
  unusableSignature: (shortAddress: string) =>
    `This signature could not be used, so no transaction took place and no fee was charged. This usually means that the wallet is on another network, or on another account than ${shortAddress}. Please check both, then try again.`,
};
