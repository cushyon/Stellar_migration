import { prisma } from "./db.js";
import { config } from "./config.js";
import { prepareContractCall, readContract, transactionResult } from "./stellar.js";
import { askEngine } from "./engine.js";
import type { RiskPicture } from "./risk.js";
import { notifyAlerts } from "./alerts.js";
import type { StepResult } from "./cycle.js";
import { keeperCycle, type KeeperDeps } from "./keeperCycle.js";

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

/// One keeper cycle: take the risk picture of this cycle, ask the engine for the
/// target allocation, and send one trade when the drift is large enough. Every
/// decision is stored, including the ones that send nothing. The rules are in
/// keeperDecision.ts. The flow is in keeperCycle.ts. This file only wires them.
///
/// Roles come from the vault config. In the product shape the base asset (XLM)
/// is the risky leg and `safe_asset` (USDC) is the safe leg; the keeper then
/// computes in safe units, with the base priced through the oracle. A vault
/// whose base asset is the safe asset works too, with KEEPER_RISKY_ASSET_ID.
///
/// The vault checks the trade again onchain. The keeper can only propose.
///
/// The `state` step of the cycle reads the picture and stores the risk row in
/// each cycle, also when the keeper is off. Null: that read failed in this cycle.
export async function runKeeper(risk: RiskPicture | null, log?: Log): Promise<StepResult | void> {
  if (!config.keeper.enabled) return;
  const router = config.keeper.routerId;
  if (!router) {
    log?.warn("[keeper] KEEPER_ROUTER_ID missing, cycle skipped");
    return;
  }
  const secret = config.keeper.operatorSecret;
  if (!secret || !config.keeper.operatorPublicKey) {
    log?.warn("[keeper] operator key missing, cycle skipped");
    return;
  }
  const deps: KeeperDeps = {
    db: prisma,
    chain: {
      read: readContract,
      prepare: (contractId, method, args) => prepareContractCall(contractId, method, args, secret),
      outcome: transactionResult,
    },
    settings: {
      vault: config.keeper.vaultId,
      indexedVault: config.vaultId,
      router,
      operator: config.keeper.operatorPublicKey,
      baseAssetId: config.baseAssetId,
      riskyAssetId: config.keeper.riskyAssetId,
      engineSumTolerancePct: config.keeper.engineSumTolerancePct,
      alertFailedCycles: config.cycle.alertFailedCycles,
      driftBps: config.keeper.driftBps,
      slippageBps: config.keeper.slippageBps,
      deadlineSeconds: config.keeper.deadlineSeconds,
      rejectBackoffSeconds: config.keeper.rejectBackoffSeconds,
      unconfirmedAlertHours: config.keeper.unconfirmedAlertHours,
      confirmTimeoutMs: config.keeper.confirmTimeoutMs,
      dryRun: config.keeper.dryRun,
    },
    askEngine: (request) =>
      askEngine(
        { url: config.keeper.engineUrl, token: config.keeper.engineToken, timeoutMs: config.keeper.engineTimeoutMs },
        request
      ),
    notify: notifyAlerts,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  return keeperCycle(deps, risk, log);
}
