/// Answer of the CPPI engine (`POST /strategy/stellar`).
export interface StrategyAnswer {
  percentageAsset1: number; // risky leg, in % of NAV
  percentageAsset2: number; // safe leg, in % of NAV
  limitOrderPrice: number;
  quantityRisky: number;
  quantitySafe: number;
  newNav: number;
  newMaxNav: number;
  floorValue: number;
  ratchetSteps: number;
}

export interface StrategyRequest {
  price_risky: number;
  price_safe: number;
  nav: number;
  max_nav: number;
  risky_amount: number;
  safe_amount: number;
  initial_capital: number;
}

export interface EngineSettings {
  url: string;
  /// Empty: the call has no Authorization header.
  token: string;
  timeoutMs: number;
}

/// The engine gave no usable answer. `reason` is short and holds no text of the
/// engine, so it can go in a stored row. The message is for the service log.
export class EngineError extends Error {
  constructor(
    readonly reason: string,
    detail?: string
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "EngineError";
  }
}

/// Ask the engine for the target allocation. Values are per share, so a deposit
/// or a withdrawal does not move the result (the CPPI math does not change with
/// the scale). The engine holds no key and never touches the chain. The answer
/// is not checked here: see `validateEngineAnswer`.
export async function askEngine(
  settings: EngineSettings,
  request: StrategyRequest,
  fetchImpl: typeof fetch = fetch
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
  // An error text of the HTTP client can repeat a header.
  const noToken = (text: string) => (settings.token ? text.split(settings.token).join("[token]") : text);

  let response: Response;
  try {
    response = await fetchImpl(`${settings.url}/strategy/stellar`, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(settings.timeoutMs),
    });
  } catch (e) {
    throw new EngineError("no answer", noToken((e as Error).message));
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const fields = typeof body === "object" && body !== null ? (body as { status?: unknown; message?: unknown }) : {};
  const message = typeof fields.message === "string" ? noToken(fields.message) : undefined;
  if (!response.ok) throw new EngineError(`HTTP ${response.status}`, message);
  if (body === undefined) throw new EngineError("the answer is not JSON");
  if (fields.status === "error") throw new EngineError("the engine reported an error", message);
  return body;
}
