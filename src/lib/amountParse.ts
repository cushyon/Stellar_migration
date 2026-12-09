export type AmountProblem = "notNumber" | "tooManyDecimals" | "zero";

export type ParsedAmount =
  | { ok: true; value: bigint }
  /** problem is null when the field is empty. */
  | { ok: false; problem: AmountProblem | null };

/**
 * Typed decimal text ("25", "25.5", ".5") to base units with string math.
 * The text has no sign, no exponent and no group separator. Extra decimals are refused, not cut.
 */
export function parseAmount(text: string, decimals: number): ParsedAmount {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, problem: null };
  const match = /^(\d*)(?:\.(\d*))?$/.exec(trimmed);
  const whole = match?.[1] ?? "";
  const fraction = match?.[2] ?? "";
  if (!match || (whole === "" && fraction === "")) return { ok: false, problem: "notNumber" };
  if (fraction.length > decimals) return { ok: false, problem: "tooManyDecimals" };
  const value =
    BigInt(whole || "0") * BigInt(10) ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
  if (value === BigInt(0)) return { ok: false, problem: "zero" };
  return { ok: true, value };
}
