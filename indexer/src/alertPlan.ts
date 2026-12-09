import type { Alert } from "./alerts.js";

export interface OpenAlert {
  key: string;
  message: string;
  firstSeenAt: Date;
  lastSentAt: Date | null;
}

export type AlertAction =
  | { kind: "open"; key: string; message: string }
  | { kind: "remind"; key: string; message: string; openMinutes: number }
  | { kind: "update"; key: string; message: string }
  | { kind: "clear"; key: string; message: string };

/// What to send and to store for the alerts of one caller. An open alert clears
/// only when its key is in `evaluated`: a caller cannot clear what it did not check.
export function planAlerts(
  open: readonly OpenAlert[],
  alerts: readonly Alert[],
  evaluated: ReadonlySet<string>,
  now: Date,
  repeatMs: number
): AlertAction[] {
  const openByKey = new Map(open.map((row) => [row.key, row]));
  const reported = new Set<string>();
  const actions: AlertAction[] = [];

  for (const { key, message } of alerts) {
    if (reported.has(key)) continue;
    reported.add(key);
    const existing = openByKey.get(key);
    if (!existing) {
      actions.push({ kind: "open", key, message });
    } else if (!existing.lastSentAt || now.getTime() - existing.lastSentAt.getTime() >= repeatMs) {
      const openMinutes = Math.round((now.getTime() - existing.firstSeenAt.getTime()) / 60_000);
      actions.push({ kind: "remind", key, message, openMinutes });
    } else {
      actions.push({ kind: "update", key, message });
    }
  }

  for (const row of open) {
    if (!reported.has(row.key) && evaluated.has(row.key)) {
      actions.push({ kind: "clear", key: row.key, message: row.message });
    }
  }
  return actions;
}
