import { prisma } from "./db.js";
import { config } from "./config.js";
import { planAlerts } from "./alertPlan.js";

/// An alert has a stable `key`, so the same problem is one alert whatever the
/// numbers in its message say. A cycle reports every alert that is true now.
export interface Alert {
  key: string;
  message: string;
}

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

/// Compare the alerts of this cycle with the ones that are open, then send what
/// changed: a new alert, a reminder after `ALERT_REPEAT_MINUTES`, or a message
/// when an alert clears. A channel that fails never stops the cycle.
export async function notifyAlerts(
  vault: string,
  alerts: Alert[],
  evaluated: ReadonlySet<string>,
  log?: Log
): Promise<void> {
  const open = await prisma.alertState.findMany({ where: { vault, active: true } });
  const now = new Date();

  for (const action of planAlerts(open, alerts, evaluated, now, config.alerts.repeatMinutes * 60_000)) {
    const { key, message } = action;
    const id = `${vault}:${key}`;
    if (action.kind === "open") {
      await prisma.alertState.upsert({
        where: { id },
        create: { id, vault, key, message, active: true, lastSentAt: now },
        update: { message, active: true, firstSeenAt: now, lastSentAt: now, resolvedAt: null },
      });
      await send(`ALERT ${key}: ${message}`, vault, log);
    } else if (action.kind === "remind") {
      await prisma.alertState.update({ where: { id }, data: { message, lastSentAt: now } });
      await send(`STILL OPEN ${key} (${action.openMinutes} min): ${message}`, vault, log);
    } else if (action.kind === "update") {
      await prisma.alertState.update({ where: { id }, data: { message } });
    } else {
      await prisma.alertState.update({ where: { id }, data: { active: false, resolvedAt: now } });
      await send(`CLEARED ${key}: ${message}`, vault, log);
    }
  }
}

/// One line with no alert state. It needs no database.
export async function sendAlertLine(text: string, log?: Log): Promise<void> {
  log?.warn(`[alert] ${text}`);
  await deliver(`[${config.alerts.label}] ${text}`, undefined, log);
}

async function send(text: string, vault: string, log?: Log): Promise<void> {
  log?.warn(`[alert] ${text}`);
  await deliver(`[${config.alerts.label}] ${text} (vault ${vault.slice(0, 6)}...)`, vault, log);
}

/// Send one line to every channel that is configured. Each channel is tried on
/// its own, so one broken channel does not hide the other.
async function deliver(line: string, vault: string | undefined, log?: Log): Promise<void> {
  const { telegramBotToken, telegramChatId, webhookUrl, timeoutMs } = config.alerts;

  if (telegramBotToken && telegramChatId) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: telegramChatId, text: line }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) log?.error(`[alert] telegram answered ${response.status}`);
    } catch (e) {
      log?.error(`[alert] telegram failed: ${(e as Error).message}`);
    }
  }

  if (webhookUrl) {
    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: line, vault }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) log?.error(`[alert] webhook answered ${response.status}`);
    } catch (e) {
      log?.error(`[alert] webhook failed: ${(e as Error).message}`);
    }
  }
}
