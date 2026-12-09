import { PrismaClient } from "@prisma/client";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import "dotenv/config";
import {
  payoutSettingsFromEnv,
  resolveByHash,
  rpcPayoutChain,
  rpcPayoutSender,
  runPayouts,
  singleConnectionUrl,
} from "../referralPayout.js";

// Referral payouts, started by hand from the shell of an operator. Never on Railway.
// Usage: tsx src/scripts/referral-payout.ts plan
//        tsx src/scripts/referral-payout.ts send
//        tsx src/scripts/referral-payout.ts resolve <hash> [--as paid|failed --reason <text>]
// plan (the default) is the dry run: it signs nothing, sends nothing and writes nothing.
// Exit code 0 when the command did its work, 1 when it stopped or was refused, 2 for a setting.

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  const command = (process.argv[2] ?? "plan") as "plan" | "send" | "resolve";
  if (!["plan", "send", "resolve"].includes(command)) {
    console.error("Usage: referral-payout.ts plan | send | resolve <hash> [--as paid|failed --reason <text>]");
    return 2;
  }
  const { settings, problems, warnings } = payoutSettingsFromEnv(process.env, command);
  for (const warning of warnings) console.warn(`[payout] ${warning}`);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[payout] ${problem}`);
    return 2;
  }

  const server = new rpc.Server(settings.rpcUrl, { allowHttp: settings.rpcUrl.startsWith("http://"), timeout: settings.rpcTimeoutMs });
  const chain = rpcPayoutChain(server, settings.passphrase);
  const db = new PrismaClient({ datasources: { db: { url: singleConnectionUrl(settings.databaseUrl) } } });
  const log = { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m) };
  try {
    if (command === "resolve") {
      const hash = process.argv[3] ?? "";
      if (!/^[0-9a-f]{64}$/.test(hash)) {
        console.error("[payout] resolve needs the hash of the batch: 64 hex characters.");
        return 2;
      }
      const as = option("--as");
      const reason = option("--reason")?.trim();
      if (as !== undefined && (!["paid", "failed"].includes(as) || !reason)) {
        console.error('[payout] --as must be "paid" or "failed", with a --reason.');
        return 2;
      }
      const result = await resolveByHash(db, chain, hash, as ? { as: as as "paid" | "failed", reason: reason! } : null);
      console.log(`[payout] ${result.message}`);
      return result.ok ? 0 : 1;
    }

    const send = command === "send";
    const sender = send
      ? rpcPayoutSender(server, settings.passphrase, settings.secret!, {
          maxFeeStroops: settings.maxFeeStroops!,
          validSeconds: settings.validSeconds!,
        })
      : null;
    // The dry run uses the public key only, to show the share balance of the payer.
    const payer = settings.secret ? Keypair.fromSecret(settings.secret).publicKey() : undefined;
    console.log(`[payout] ${settings.network}, vault ${settings.rules.vault}, RPC host ${new URL(settings.rpcUrl).host}, payer ${payer ?? "not set"}, ${send ? "SEND" : "dry run"}`);
    const report = await runPayouts(db, chain, sender, settings.rules, { send }, log);
    for (const batch of report.plan?.batches ?? []) {
      console.log(`[payout] plan: ${batch.shares} shares to ${batch.referrer}, rewards ${batch.rewardIds.join(", ")}`);
    }
    for (const held of report.plan?.held ?? []) {
      console.log(`[payout] not paid now: reward ${held.rewardId} of ${held.referee}: ${held.reason}`);
    }
    if (!send && payer && report.plan) {
      const total = report.plan.batches.reduce((sum, b) => sum + b.shares, 0n);
      console.log(`[payout] the payer holds ${await chain.balance(settings.rules.vault, payer)} shares; the plan needs ${total}`);
    }
    console.log(`[payout] ${report.status}: ${report.message}`);
    return report.status === "done" || report.status === "planned" ? 0 : 1;
  } finally {
    await db.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`[payout] the run stopped: ${(e as Error).message}`);
    process.exit(1);
  });
