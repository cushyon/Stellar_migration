import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import type { PrismaClient } from "@prisma/client";
import { priceHistory, vaultStats, vaultHistory, userPositions, userPositionHistory } from "./metrics.js";
import { EVENT_ID_PATTERN, governanceEvents, strategyEvents } from "./eventViews.js";
import {
  claimReferral,
  claimText,
  createSignedCode,
  decodeLogCursor,
  getOrCreateCode,
  REFERRAL_LOG_MAX_PAGE,
  referralLog,
  referralSummary,
  refusalText,
  type Refusal,
  type ReferralRules,
} from "./referral.js";
import { codeMessage } from "./referralMessage.js";
import type { RateLimitSettings, ServiceMode } from "./configFromEnv.js";
import { registerHealth, type HealthRows } from "./health.js";
import {
  ApiError,
  SCHEMA,
  corsOptions,
  installErrorHandlers,
  installRateLimit,
  alertKey,
  assertAccount,
  assertHolder,
  assertKnownVault,
  invalid,
  notFound,
  publicRun,
  type GuardConfig,
} from "./apiGuards.js";

export interface ApiContext {
  db: PrismaClient;
  network: string;
  vaultId: string;
  /// The keeper can drive another vault: its risk rows and its decisions are under this id.
  keeperVaultId: string;
  baseAssetId: string;
  referrerShareBps: number;
  historyMaxPoints: number | undefined;
  /// The host of the web app in the referral texts. No value: the claim text of before (testnet only).
  appDomain?: string;
  /// The onchain share balance, for the claim rule on mainnet.
  shareBalance?: (vault: string, address: string) => Promise<bigint>;
}

const BODY_LIMIT_BYTES = 8192;

export interface AppSettings {
  mode: ServiceMode;
  network: string;
  origins: readonly string[];
  rateLimit: RateLimitSettings | undefined;
  clientAddressHeader: string | undefined;
  healthStaleSeconds: number | undefined;
  readHealth: () => Promise<HealthRows>;
  api: ApiContext;
  logger?: boolean;
  /// The clock of the rate limit.
  now?: () => number;
}

/// The HTTP service. The worker serves /live and /health only.
export async function createApp(settings: AppSettings): Promise<FastifyInstance> {
  const app = Fastify({ logger: settings.logger ?? true, bodyLimit: BODY_LIMIT_BYTES });
  installErrorHandlers(app);
  const servesApi = settings.mode !== "worker";
  if (servesApi) {
    await app.register(cors, corsOptions(settings.origins));
    installRateLimit(app, settings.rateLimit, settings.clientAddressHeader, settings.now);
  }
  registerHealth(
    app,
    { network: settings.network, mode: settings.mode, staleSeconds: settings.healthStaleSeconds },
    settings.readHealth
  );
  if (servesApi) await registerRoutes(app, settings.api);
  return app;
}

const MESSAGE_FIELDS = "vault, address and code are required";
const CLAIM_FIELDS = "vault, address, code, issuedAt and signature are required";
const CODE_FIELDS = "address, issuedAt and signature are required";

export async function registerRoutes(app: FastifyInstance, ctx: ApiContext): Promise<void> {
  const prisma = ctx.db;
  const vaults = [...new Set([ctx.vaultId, ctx.keeperVaultId])];
  const write: GuardConfig = { rateLimit: "write" };
  const network = ctx.network === "mainnet" ? "mainnet" : "testnet";
  const rules: ReferralRules = {
    network,
    vaultId: ctx.vaultId,
    appDomain: ctx.appDomain,
    shareBalance: ctx.shareBalance,
  };
  const refused = (result: Refusal) => new ApiError(result.status, result.code, refusalText(result.code, network));
  const log = { info: (m: string) => app.log.info(m), warn: (m: string) => app.log.warn(m) };

  const vaultParams = { type: "object", required: ["id"], properties: { id: SCHEMA.contractId } };
  const holderParams = { type: "object", required: ["address"], properties: { address: SCHEMA.holder } };
  const rangeQuery = { type: "object", properties: { range: SCHEMA.range } };

  // The network and the ids that this service serves, so that a client can compare them with its own.
  app.get("/meta", async () => ({ network: ctx.network, vaultId: ctx.vaultId, baseAssetId: ctx.baseAssetId }));

  // TVL, allocation split, performance (latest snapshot).
  app.get("/vaults/:id/stats", { schema: { params: vaultParams } }, async (req) => {
    const { id } = req.params as { id: string };
    assertKnownVault(id, vaults);
    const stats = await vaultStats(prisma, id);
    if (!stats) throw notFound("no snapshot yet");
    return stats;
  });

  // Snapshot time series. ?range=7d|30d|60d|90d|all
  app.get("/vaults/:id/history", { schema: { params: vaultParams, querystring: rangeQuery } }, async (req) => {
    const { id } = req.params as { id: string };
    const { range } = req.query as { range: string };
    assertKnownVault(id, vaults);
    return vaultHistory(prisma, id, range, ctx.historyMaxPoints);
  });

  // Share holdings for an address across vaults.
  app.get("/users/:address/positions", { schema: { params: holderParams } }, async (req) => {
    const { address } = req.params as { address: string };
    assertHolder(address);
    return userPositions(prisma, address);
  });

  // Position value time series for one address in one vault. ?range=7d|30d|60d|90d|all
  app.get(
    "/users/:address/vaults/:id/history",
    {
      schema: {
        params: {
          type: "object",
          required: ["address", "id"],
          properties: { address: SCHEMA.holder, id: SCHEMA.contractId },
        },
        querystring: rangeQuery,
      },
    },
    async (req) => {
      const { address, id } = req.params as { address: string; id: string };
      const { range } = req.query as { range: string };
      assertHolder(address);
      assertKnownVault(id, vaults);
      return userPositionHistory(prisma, id, address, range, ctx.historyMaxPoints);
    }
  );

  // Risk picture of the last cycles: distance to the floor, oracle, pause state.
  app.get(
    "/vaults/:id/risk",
    { schema: { params: vaultParams, querystring: { type: "object", properties: { limit: SCHEMA.count(1) } } } },
    async (req) => {
      const { id } = req.params as { id: string };
      const { limit } = req.query as { limit: number };
      assertKnownVault(id, vaults);
      const rows = await prisma.riskSnapshot.findMany({
        where: { vault: id },
        orderBy: { ts: "desc" },
        take: Math.min(limit, 200),
      });
      if (rows.length === 0) throw notFound("no risk snapshot yet");
      // The stored alert text can repeat an RPC error. The answer holds the alert keys.
      const history = rows.map((row) => ({ ...row, alerts: row.alerts.map(alertKey) }));
      return { latest: history[0], history };
    }
  );

  // Keeper decisions, newest first: what it proposed and what the vault answered.
  // ?trades=1 gives only the trades that went to the network: buy_risky and
  // sell_risky with status submitted, rejected or unknown. The keeper writes one
  // hold row per cycle, so the trades would otherwise fall out of any recent
  // window within minutes. A dry run, a call that was not sent, an expired call
  // and a record_stop row are not trades.
  app.get(
    "/vaults/:id/strategy-runs",
    {
      schema: {
        params: vaultParams,
        querystring: {
          type: "object",
          properties: { limit: SCHEMA.count(50), trades: { type: "string", maxLength: 8 } },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { limit, trades } = req.query as { limit: number; trades?: string };
      assertKnownVault(id, vaults);
      const rows = await prisma.strategyRun.findMany({
        where:
          trades === "1"
            ? {
                vault: id,
                action: { in: ["buy_risky", "sell_risky"] },
                status: { in: ["submitted", "rejected", "unknown"] },
              }
            : { vault: id },
        orderBy: { ts: "desc" },
        take: Math.min(limit, 500),
      });
      return rows.map(publicRun);
    }
  );

  // The indexed events of the vault, newest first. ?limit= rows (at most EVENT_PAGE_MAX),
  // ?before= the id of the last row of the page before. Only the vault that the service indexes.
  const eventQuery = {
    type: "object",
    properties: { limit: SCHEMA.count(50), before: { type: "string", pattern: EVENT_ID_PATTERN } },
  };

  // Admin changes: config, roles, admin proposals, epoch, deposit cap, upgrade, code lock, pause.
  app.get("/vaults/:id/governance-events", { schema: { params: vaultParams, querystring: eventQuery } }, async (req) => {
    const { id } = req.params as { id: string };
    const { limit, before } = req.query as { limit: number; before?: string };
    if (id !== ctx.vaultId) throw notFound();
    return governanceEvents(prisma, id, { limit, before });
  });

  // Onchain trades of the strategy, with the keeper decision of the same transaction.
  app.get("/vaults/:id/strategy-events", { schema: { params: vaultParams, querystring: eventQuery } }, async (req) => {
    const { id } = req.params as { id: string };
    const { limit, before } = req.query as { limit: number; before?: string };
    if (id !== ctx.vaultId) throw notFound();
    return strategyEvents(prisma, id, ctx.baseAssetId, { limit, before });
  });

  // Stored USD price history for a ticker (accumulated from the Reflector
  // oracle each cycle; served from the indexer DB). ?days=7|30|90|365
  app.get(
    "/prices/:symbol",
    {
      schema: {
        params: { type: "object", required: ["symbol"], properties: { symbol: SCHEMA.symbol } },
        querystring: { type: "object", properties: { days: SCHEMA.count(30) } },
      },
    },
    async (req) => {
      const { symbol } = req.params as { symbol: string };
      const { days } = req.query as { days: number };
      return priceHistory(prisma, symbol.toUpperCase(), Math.min(days, 365));
    }
  );

  // Referral: the code of a wallet, the owner of a code, and the referral picture of a wallet.
  // On testnet the first request creates the code with no signature, as the web app of today
  // expects. On mainnet this route only reads: a code needs the signed request below.
  app.get(
    "/referrals/code/:address",
    {
      config: write,
      schema: { params: { type: "object", required: ["address"], properties: { address: SCHEMA.account } } },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      assertAccount(address);
      if (network === "mainnet") {
        const row = await prisma.referralCode.findUnique({ where: { address } });
        if (!row) throw notFound();
        return { address, code: row.code };
      }
      return { address, code: await getOrCreateCode(prisma, address, log) };
    }
  );

  // With no app domain (testnet only) the signed invite link is off: the two routes answer 404.
  const appDomain = ctx.appDomain;
  {
    // The text that a wallet signs to create its invite link.
    app.get(
      "/referrals/code-message",
      {
        config: { rateLimit: "write", invalidText: CODE_FIELDS } satisfies GuardConfig,
        schema: {
          querystring: { type: "object", required: ["address"], properties: { address: SCHEMA.account } },
        },
      },
      async (req) => {
        const { address } = req.query as { address: string };
        assertAccount(address, CODE_FIELDS);
        if (!appDomain) throw notFound();
        const issuedAt = Math.floor(Date.now() / 1000);
        return { issuedAt, message: codeMessage({ address, issuedAt }, { appDomain, network }) };
      }
    );

    app.post(
      "/referrals/code",
      {
        config: { rateLimit: "write", invalidText: CODE_FIELDS } satisfies GuardConfig,
        schema: {
          body: {
            type: "object",
            required: ["address", "issuedAt", "signature"],
            properties: {
              address: SCHEMA.account,
              issuedAt: { type: "integer", minimum: 1 },
              signature: { type: "string", minLength: 1, maxLength: 256 },
            },
          },
        },
      },
      async (req) => {
        const body = req.body as { address: string; issuedAt: number; signature: string };
        assertAccount(body.address, CODE_FIELDS);
        if (!appDomain) throw notFound();
        const result = await createSignedCode(prisma, body, rules, log);
        if (!result.ok) throw refused(result);
        return { address: result.address, code: result.code, created: result.created };
      }
    );
  }

  app.get(
    "/referrals/:code",
    { schema: { params: { type: "object", required: ["code"], properties: { code: SCHEMA.referralCode } } } },
    async (req) => {
      const { code } = req.params as { code: string };
      const row = await prisma.referralCode.findUnique({ where: { code: code.toUpperCase() } });
      if (!row) throw new ApiError(404, "code_unknown", "unknown referral code");
      return { code: row.code, referrer: row.address };
    }
  );

  // The message that a referee must sign to claim a code. The frontend asks
  // for it, the wallet shows it, and the signature comes back to /claim.
  app.get(
    "/referrals/message",
    {
      config: { rateLimit: "write", invalidText: MESSAGE_FIELDS } satisfies GuardConfig,
      schema: {
        querystring: {
          type: "object",
          required: ["vault", "address", "code"],
          properties: { vault: SCHEMA.contractId, address: SCHEMA.account, code: SCHEMA.referralCode },
        },
      },
    },
    async (req) => {
      const { vault, address, code } = req.query as { vault: string; address: string; code: string };
      assertAccount(address, MESSAGE_FIELDS);
      if (vault !== ctx.vaultId) throw refused({ ok: false, code: "vault_mismatch", status: 400 });
      const issuedAt = Math.floor(Date.now() / 1000);
      return { issuedAt, message: claimText(rules, { vault, referee: address, code: code.toUpperCase(), issuedAt }) };
    }
  );

  app.post(
    "/referrals/claim",
    {
      config: { rateLimit: "write", invalidText: CLAIM_FIELDS } satisfies GuardConfig,
      schema: {
        body: {
          type: "object",
          required: ["vault", "address", "code", "issuedAt", "signature"],
          properties: {
            vault: SCHEMA.contractId,
            address: SCHEMA.account,
            code: SCHEMA.referralCode,
            issuedAt: { type: "integer", minimum: 1 },
            signature: { type: "string", minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    async (req) => {
      const body = req.body as { vault: string; address: string; code: string; issuedAt: number; signature: string };
      assertAccount(body.address, CLAIM_FIELDS);
      const result = await claimReferral(
        prisma,
        {
          vault: body.vault,
          referee: body.address,
          code: body.code,
          issuedAt: body.issuedAt,
          signature: body.signature,
        },
        rules,
        log
      );
      if (!result.ok) throw refused(result);
      return result;
    }
  );

  // The public referral log of the vault, for a check with public chain data (scripts/referral-proof-check.ts).
  // ?limit= rows of one page (at most REFERRAL_LOG_MAX_PAGE), ?cursor= the `next` of the page before.
  app.get(
    "/vaults/:id/referral-log",
    {
      schema: {
        params: vaultParams,
        querystring: {
          type: "object",
          properties: { limit: SCHEMA.count(100), cursor: { type: "string", minLength: 1, maxLength: 200 } },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { limit, cursor } = req.query as { limit: number; cursor?: string };
      if (id !== ctx.vaultId) throw notFound();
      const position = cursor === undefined ? undefined : decodeLogCursor(cursor);
      if (position === null) throw invalid();
      return referralLog(prisma, id, ctx.referrerShareBps, network, { limit: Math.min(limit, REFERRAL_LOG_MAX_PAGE), cursor: position });
    }
  );

  app.get("/users/:address/referrals", { schema: { params: holderParams } }, async (req) => {
    const { address } = req.params as { address: string };
    assertHolder(address);
    return referralSummary(prisma, ctx.referrerShareBps, address);
  });
}
