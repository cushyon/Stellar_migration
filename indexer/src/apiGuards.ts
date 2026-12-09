import { isIP } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import type { RateLimitSettings } from "./configFromEnv.js";

/// The `code` of an error body. The web app maps a code to its own text.
export type ApiErrorCode =
  | "request_invalid"
  | "not_found"
  | "rate_limited"
  | "internal_error"
  | "service_unavailable"
  | "claim_expired"
  | "signature_invalid"
  | "code_unknown"
  | "self_referral"
  | "already_holder"
  | "vault_mismatch";

/// The sentence of an error body when the route gives no text of its own.
export const API_TEXT = {
  request_invalid: "Some information is missing from this request. Please refresh the page and try again.",
  not_found: "We could not find what you asked for.",
  rate_limited: "We received too many requests from your connection. Please wait a moment, then try again.",
  internal_error: "Something went wrong on our side. Your funds are not affected. Please try again in a moment.",
  service_unavailable: "We could not check your wallet on the network just now. Please try again in a moment.",
} as const;

export interface ApiErrorBody {
  code: ApiErrorCode;
  error: string;
}

export function apiBody(code: keyof typeof API_TEXT, text?: string): ApiErrorBody {
  return { code, error: text ?? API_TEXT[code] };
}

/// An error that a route answers with on purpose. Its text goes to the caller.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    text: string
  ) {
    super(text);
    this.name = "ApiError";
  }
}

export const notFound = (text?: string) => new ApiError(404, "not_found", text ?? API_TEXT.not_found);
export const invalid = (text?: string) => new ApiError(400, "request_invalid", text ?? API_TEXT.request_invalid);

/// Route settings that the guards read.
export interface GuardConfig {
  /// `write`: the lower limit, for a route that writes or gives a message to sign. `off`: no limit.
  rateLimit?: "read" | "write" | "off";
  /// The text for a request that the schema refuses.
  invalidText?: string;
}

/// Each error leaves as `{ code, error }`. A text of an unexpected error goes
/// to the service log only.
export function installErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(apiBody("not_found")));
  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.status).send({ code: error.code, error: error.message });
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status === 404) return reply.code(404).send(apiBody("not_found"));
    if (status === 429) return reply.code(429).send(apiBody("rate_limited"));
    if (status >= 400 && status < 500) {
      // The schema, the body size, the content type or the JSON of the request.
      const config = request.routeOptions?.config as GuardConfig | undefined;
      return reply.code(status).send(apiBody("request_invalid", config?.invalidText));
    }
    request.log.error({ err: error }, "[api] the request failed");
    return reply.code(500).send(apiBody("internal_error"));
  });
}

/// A count for each key in a fixed window. In the memory of one process.
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 100_000
  ) {}

  take(key: string, max: number): { allowed: boolean; retryAfterSeconds: number } {
    const at = this.now();
    let window = this.windows.get(key);
    if (window && window.resetAt <= at) {
      this.windows.delete(key);
      window = undefined;
    }
    if (!window) {
      if (this.windows.size >= this.maxKeys) this.sweep(at);
      // A flood of new callers must not fill the memory, and must not lock out the next caller:
      // the oldest window goes. The map keeps the order of insertion.
      while (this.windows.size >= this.maxKeys) {
        const oldest = this.windows.keys().next().value;
        if (oldest === undefined) break;
        this.windows.delete(oldest);
      }
      window = { count: 0, resetAt: at + this.windowMs };
      this.windows.set(key, window);
    }
    window.count += 1;
    if (window.count <= max) return { allowed: true, retryAfterSeconds: 0 };
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - at) / 1000)) };
  }

  get size(): number {
    return this.windows.size;
  }

  private sweep(at: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= at) this.windows.delete(key);
    }
  }
}

/// The limit key of an address. An IPv6 caller usually holds a full /64, so the
/// key is that /64. An IPv4 address in IPv6 form is the IPv4 address.
export function addressKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (isIP(address) !== 6) return address;
  const [head, tail = ""] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/// The caller address. With `header`, the value of that header, which the host proxy
/// sets and which replaces a copy from the caller (Railway: `x-real-ip`). With no
/// header, or with a value that is not an IP address, the address of the connection.
export function callerAddress(request: FastifyRequest, header: string | undefined): string {
  if (header) {
    const raw = request.headers[header];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (value && isIP(value) !== 0) return value;
  }
  return request.ip;
}

/// One limit for each caller address and route.
/// Register it after the CORS plugin, so that a 429 answer has the CORS headers.
export function installRateLimit(
  app: FastifyInstance,
  settings: RateLimitSettings | undefined,
  addressHeader: string | undefined,
  now: () => number = Date.now
): void {
  if (!settings) return;
  const limiter = new RateLimiter(settings.windowSeconds * 1000, now);
  app.addHook("onRequest", async (request, reply) => {
    if (request.method === "OPTIONS") return;
    const kind = (request.routeOptions?.config as GuardConfig | undefined)?.rateLimit ?? "read";
    if (kind === "off") return;
    const route = request.is404 ? "unknown" : (request.routeOptions?.url ?? "unknown");
    const max = kind === "write" ? settings.writeMax : settings.max;
    const address = addressKey(callerAddress(request, addressHeader));
    const result = limiter.take(`${address}|${request.method}|${route}`, max);
    if (result.allowed) return;
    reply.code(429).header("Retry-After", String(result.retryAfterSeconds)).send(apiBody("rate_limited"));
    return reply;
  });
}

/// With no allowlist (testnet only) the answer is the answer of before: each origin.
export function corsOptions(origins: readonly string[]): { origin: true | string[]; methods?: string[] } {
  return origins.length === 0 ? { origin: true } : { origin: [...origins], methods: ["GET", "POST"] };
}

const STRKEY = "[A-Z2-7]{55}";
export const SCHEMA = {
  contractId: { type: "string", pattern: `^C${STRKEY}$` },
  /// A share holder: an account or a contract.
  holder: { type: "string", pattern: `^[GC]${STRKEY}$` },
  account: { type: "string", pattern: `^G${STRKEY}$` },
  range: { type: "string", enum: ["7d", "30d", "60d", "90d", "all"], default: "30d" },
  referralCode: { type: "string", pattern: "^[A-Za-z0-9]{1,12}$" },
  symbol: { type: "string", pattern: "^[A-Za-z0-9]{1,12}$" },
  count: (fallback: number) => ({ type: "integer", minimum: 1, maximum: 1_000_000, default: fallback }),
} as const;

/// The pattern does not check the checksum of an address.
export function assertHolder(address: string): void {
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) throw invalid();
}

export function assertAccount(address: string, text?: string): void {
  if (!StrKey.isValidEd25519PublicKey(address)) throw invalid(text);
}

/// The service serves its own vaults only.
export function assertKnownVault(id: string, vaults: readonly string[]): void {
  if (!vaults.includes(id)) throw notFound();
}

const ALERT_KEYS: readonly [RegExp, string][] = [
  [/^share value unavailable/, "oracle"],
  [/^the vault is paused$/, "paused"],
  [/^the vault has no shares$/, "no_shares"],
  [/^no epoch is active/, "epoch_not_started"],
  [/at or under the floor/, "floor_reached"],
  [/close to the floor/, "cushion"],
];

/// The risk rows store the alert text, and a text can repeat an RPC error.
/// The API serves the key of the alert only.
export function alertKey(stored: string): string {
  if (/^[a-z][a-z_]{0,39}$/.test(stored)) return stored;
  return ALERT_KEYS.find(([pattern]) => pattern.test(stored))?.[1] ?? "other";
}

/// The public fields of a keeper decision. `detail` can hold an RPC error text.
export function publicRun<
  T extends {
    id: number;
    ts: Date;
    action: string;
    status: string;
    targetRiskyPct: number | null;
    actualRiskyPct: number | null;
    amountIn: unknown;
    txHash: string | null;
    errorCode: number | null;
  },
>(row: T) {
  return {
    id: row.id,
    ts: row.ts,
    action: row.action,
    status: row.status,
    targetRiskyPct: row.targetRiskyPct,
    actualRiskyPct: row.actualRiskyPct,
    amountIn: row.amountIn,
    txHash: row.txHash,
    errorCode: row.errorCode,
  };
}
