import { Networks, StrKey } from "@stellar/stellar-sdk";
import { publicChainReader, readLogPages, runProof, type ReferralLog } from "../referralProof.js";

// Check the public referral log of a vault with public chain data only. No database, no key.
// Usage: tsx src/scripts/referral-proof-check.ts <api url> <vault id> [--network testnet|mainnet]
//        [--rpc <url>] [--horizon <url>] [--accept-unchecked]
// Exit code 0 only when each row agrees (with --accept-unchecked: when no row fails).

const PUBLIC = {
  testnet: { rpc: "https://soroban-testnet.stellar.org", horizon: "https://horizon-testnet.stellar.org", passphrase: Networks.TESTNET },
  mainnet: { rpc: "", horizon: "https://horizon.stellar.org", passphrase: Networks.PUBLIC },
};

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const [apiUrl, vault] = process.argv.slice(2);
  if (!apiUrl || !vault || !StrKey.isValidContract(vault)) {
    console.error("Usage: referral-proof-check.ts <api url> <vault id> [--network testnet|mainnet] [--rpc <url>] [--horizon <url>] [--accept-unchecked]");
    process.exit(2);
  }
  const base = `${apiUrl.replace(/\/$/, "")}/vaults/${vault}/referral-log?limit=500`;
  const log = await readLogPages(async (cursor) => {
    const response = await fetch(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`The API answered ${response.status} for the referral log.`);
    return (await response.json()) as ReferralLog;
  });
  const network = (option("--network") ?? log.network) as "testnet" | "mainnet";
  if (network !== "testnet" && network !== "mainnet") {
    console.error('--network must be "testnet" or "mainnet".');
    process.exit(2);
  }
  const rpcUrl = option("--rpc") ?? PUBLIC[network].rpc;
  const horizonUrl = option("--horizon") ?? PUBLIC[network].horizon;
  if (log.vault !== vault) {
    console.error(`The log is for ${log.vault}, not for ${vault}.`);
    process.exit(1);
  }
  if (log.network !== network) console.log(`Note: the API says ${log.network}. The check uses ${network}.`);

  const { rows, passed } = await runProof(log, publicChainReader(rpcUrl, horizonUrl, PUBLIC[network].passphrase), {
    network,
    acceptUnchecked: process.argv.includes("--accept-unchecked"),
  });
  console.log(`vault ${vault}, ${network}, referrer share ${log.referrerShareBps} bps, RPC ${rpcUrl ? new URL(rpcUrl).host : "none"}, Horizon ${new URL(horizonUrl).host}`);
  console.log(`${"row".padEnd(7)} | ${"id".padEnd(8)} | ${"wallet".padEnd(13)} | ${"result".padEnd(9)} | checks`);
  for (const row of rows) {
    const wallet = `${row.wallet.slice(0, 5)}...${row.wallet.slice(-5)}`;
    console.log(`${row.kind.padEnd(7)} | ${row.id.padEnd(8)} | ${wallet} | ${row.verdict.padEnd(9)} | ${row.notes.join("; ")}`);
  }
  const count = (verdict: string) => rows.filter((row) => row.verdict === verdict).length;
  console.log(`${log.claims.length} claims, ${log.rewards.length} rewards, ${log.payouts?.length ?? 0} payout batches.`);
  console.log(`${rows.length} rows: ${count("ok")} ok, ${count("FAIL")} failed, ${count("UNCHECKED")} not checked onchain. ${passed ? "PASS" : "NO PASS"}`);
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(`The check stopped: ${(e as Error).message}`);
  process.exit(2);
});
