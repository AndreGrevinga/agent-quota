/**
 * Budget-Ampel für die Agenten-CLIs (reine Logik, ohne Prozesse und Dateien; die CLI steht in cli.ts).
 * Stammt aus Elenko (tools/agents); die Verweise ELE-xx meinen Tickets dort.
 *
 * Töpfe:
 *   claude      Claude Code mit dem Anthropic-Abo (`claude -p /usage`)
 *   claude-fable  dasselbe Abo, eigenes Wochenlimit für Fable (nur auf Ansage: Label „Fable“ oder --pool)
 *   gemini      Antigravity, Gemini-Modelle (`agy -p /quota`)
 *   agy-claude  Antigravity, „Claude and GPT models“: Claude über Googles Kontingent (`agy -p /quota`)
 *   codex       Codex CLI (app-server, ersatzweise letzte Session)
 *
 * Tempo = verbraucht % − vergangene Zeit des langen Fensters %. Positiv heißt: schneller als der Plan.
 */

export const POOL_IDS = ["claude", "claude-fable", "gemini", "agy-claude", "codex"] as const;
export type PoolId = (typeof POOL_IDS)[number];

export const POOL_INFO: Record<PoolId, { label: string; cli: string }> = {
  claude: { label: "Claude Code (Abo)", cli: "claude" },
  "claude-fable": { label: "Claude Code Fable", cli: "claude --model claude-fable-5-2" },
  gemini: { label: "Antigravity Gemini", cli: "agy --model gemini-…" },
  "agy-claude": { label: "Antigravity Claude", cli: "agy --model claude-…" },
  codex: { label: "Codex", cli: "codex" },
};

export const SESSION_MIN = 5 * 60;
export const WEEK_MIN = 7 * 24 * 60;

/** Ein Limit-Fenster. `resetsAt` als ISO-Zeit, damit Snapshots ohne Umwandlung in JSON passen. */
export type Window = { usedPct: number; resetsAt: string; lengthMin: number };

export type Pool = {
  id: PoolId;
  /** Kurzes Fenster (5 h), falls der Topf eins hat. */
  session?: Window;
  /** Langes Fenster (Woche, bei Codex Free 30 Tage). Danach richtet sich das Tempo. */
  long?: Window;
  /** Weiteres langes Fenster, auf das der Topf ebenfalls zählt (Fable zählt auch auf die Abo-Woche „all models“). */
  sharedLong?: Window;
  /** Zeitpunkt der Messung. */
  asOf: string;
  blockedReason?: string;
  error?: string;
  note?: string;
};

export type State = "ziehen" | "normal" | "bremsen" | "gesperrt" | "unbekannt";
export type Assessment = { state: State; pace?: number; reason: string };

export const LIMITS = {
  /** Tempo darüber: Topf nur noch für Kernaufgaben. */
  paceFast: 10,
  /** Tempo darunter und Reset bald: Topf bekommt Zusatzarbeit. */
  paceSlow: -10,
  pullWithinHours: 24,
  /** Zweite Bedingung für „ziehen“: Fenster mindestens so weit vergangen (in %) … */
  pullEarlyElapsedPct: 50,
  /** … und das lange Fenster höchstens so lang (Minuten): Wochenfenster ja, die 30 Tage von Codex nicht. */
  pullEarlyMaxWindowMin: 7 * 24 * 60,
  /** … und Tempo darunter (mehr als 25 Punkte hinter dem Plan). */
  pullEarlyPace: -25,
  /** 5-h-Fenster ab hier: keine neuen Aufgaben in diesem Topf. */
  sessionBlockPct: 85,
  longBlockPct: 98,
  /** Neue Tickets nur in Töpfe mit mindestens so viel Rest (in %, langes Fenster), sonst gesperrt; Reviews sind davon ausgenommen. */
  minRestPct: 20,
  /** Geschätzter Verbrauch eines Ticket-Workers im langen Fenster (Prozentpunkte), abgezogen vom Rest … */
  ticketCostPct: 5,
  /** … für jeden Ticket-Start in diesem Topf innerhalb dieser Zeit (Minuten); so lange taucht sein Verbrauch kaum in der Ablesung auf. */
  startLookbackMin: 60,
  /** Bricht ein Worker wegen Kontingent ab, ohne einen Reset zu nennen: Topf so lange (Minuten) für neue Tickets und Reviews sperren. */
  quotaStopFallbackMin: 60,
} as const;

const HOUR = 3_600_000;

/** Liegt der Reset in der Vergangenheit, ist das Fenster inzwischen neu: 0 % und nächster Reset. */
export function effectiveWindow(w: Window, now: Date): Window {
  const lengthMs = w.lengthMin * 60_000;
  let reset = Date.parse(w.resetsAt);
  if (reset > now.getTime()) return w;
  while (reset <= now.getTime()) reset += lengthMs;
  return { usedPct: 0, resetsAt: new Date(reset).toISOString(), lengthMin: w.lengthMin };
}

/** Anteil des Fensters, der vergangen ist, in Prozent (0 bis 100). */
export function elapsedPctOf(w: Window, now: Date): number {
  const left = (Date.parse(w.resetsAt) - now.getTime()) / (w.lengthMin * 60_000);
  return Math.min(1, Math.max(0, 1 - left)) * 100;
}

export function paceOf(w: Window, now: Date): number {
  return Math.round(w.usedPct - elapsedPctOf(w, now));
}

/** Töpfe, die auf die Abo-Woche „all models“ zählen: Ein Start in einem mindert den Rest dieser Woche für beide. */
const ABO_WEEK: PoolId[] = ["claude", "claude-fable"];

/**
 * Zustand für ein neues Ticket: wie `assess`, aber ein Topf mit weniger als `LIMITS.minRestPct` Rest ist für neue
 * Tickets gesperrt. Reviews (kurz) und `--pool` wählen ohne diese Regel (ELE-207).
 * Vom Rest jedes langen Fensters geht pro Ticket-Start der letzten Stunde (`recentStarts`, je Topf) der geschätzte
 * Verbrauch eines Workers ab, damit eine Ablesung nicht mehrere Starts auf denselben knappen Topf schickt.
 * Die Abo-Woche zählt die Starts von claude und claude-fable zusammen; Fables eigene Woche nur die eigenen.
 */
export function assessForTicket(pool: Pool, now: Date, recentStarts: Partial<Record<PoolId, number>> = {}, stops: QuotaStop[] = []): Assessment {
  const a = withStops(assess(pool, now), pool.id, stops, now);
  if (a.state !== "ziehen" && a.state !== "normal" && a.state !== "bremsen") return a;
  const count = (ids: PoolId[]) => ids.reduce((n, id) => n + (recentStarts[id] ?? 0), 0);
  const windows: { w: Window; starts: number }[] = [];
  // Das lange Fenster von claude ist die Abo-Woche; das von claude-fable dessen eigene Woche, die Abo-Woche ist sharedLong.
  if (pool.long) windows.push({ w: pool.long, starts: pool.id === "claude" ? count(ABO_WEEK) : count([pool.id]) });
  if (pool.sharedLong) windows.push({ w: pool.sharedLong, starts: count(ABO_WEEK) });
  const tight = windows
    .map(({ w, starts }) => {
      const rest = 100 - effectiveWindow(w, now).usedPct;
      return { rest, starts, left: rest - starts * LIMITS.ticketCostPct };
    })
    .sort((x, y) => x.left - y.left)[0];
  if (!tight || tight.left >= LIMITS.minRestPct) return a;
  const n = tight.starts;
  const starts = n ? `, abzüglich ${n} Ticket-Start${n > 1 ? "s" : ""} der letzten Stunde etwa ${fmtPct(Math.max(0, tight.left))}` : "";
  return { state: "gesperrt", pace: a.pace, reason: `nur noch ${fmtPct(tight.rest)} frei${starts}, zu knapp für neue Tickets (Mindestrest ${LIMITS.minRestPct} %)` };
}

// ---------------------------------------------------------------------------
// Abbruch wegen Kontingent (ELE-245): Die Ablesung kann danebenliegen, z. B. bei einem Limit, das `agy /quota` nicht
// zeigt. Bricht ein Worker mit „quota reached“ ab, ist der Topf bis zum genannten Reset für neue Tickets und Reviews gesperrt.

/** Ein Worker dieses Topfs brach wegen Kontingent ab; bis `until` (ISO) gehen keine neuen Tickets dorthin. */
export type QuotaStop = { pool: PoolId; until: string; reason: string };

const QUOTA_HIT = /quota (?:reached|exceeded|exhausted)|usage limit|rate limit (?:reached|exceeded)|limit reached|hit (?:your|the) (?:\S+\s+)?limit|out of (?:credits|quota)/i;
const RESETS_IN = /resets? in\s+((?:\d+\s*[dhms]\s*)+)/i;
const RESETS_AT = /resets?\s+(?:at\s+)?((?:[a-z]{3}[a-z]*\.? \d{1,2},?\s+(?:at\s+)?)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([^)]+\))?)/i;

/**
 * Erkennt in der letzten Ausgabe eines Workers einen Abbruch wegen Kontingent, z. B.
 * „⚠ Third-party quota reached. … Resets in 1h39m41s.“ (agy), „… usage limit reached · resets 3pm (Europe/Berlin)“ oder
 * „You've hit your limit · resets 3pm (UTC)“ (claude, auch „your 5-hour limit“, „your weekly limit“).
 * `at`: Zeitpunkt der Ausgabe, von dem aus „Resets in …“ zählt. Ohne erkennbaren Reset: `LIMITS.quotaStopFallbackMin`.
 */
export function parseQuotaStop(text: string, at: Date): { reason: string; until: string } | undefined {
  const line = text.split("\n").find((l) => QUOTA_HIT.test(l));
  if (!line) return undefined;
  const sentence = (line.split(/[.·]\s/).find((s) => QUOTA_HIT.test(s)) ?? line).replace(/^[^\p{L}\d]+/u, "").replace(/\.$/, "").trim();
  const inMatch = RESETS_IN.exec(text);
  let until: Date | undefined;
  let reset = "";
  if (inMatch) {
    const unit: Record<string, number> = { d: 86_400_000, h: HOUR, m: 60_000, s: 1000 };
    const ms = [...inMatch[1]!.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, n, u]) => sum + Number(n) * unit[u!.toLowerCase()]!, 0);
    until = new Date(at.getTime() + ms);
    reset = `, Reset in ${inMatch[1]!.replace(/\d+s$/, "").replace(/\s+/g, "") || inMatch[1]!.trim()}`;
  } else {
    const atMatch = RESETS_AT.exec(text);
    if (atMatch) {
      try {
        until = parseClaudeReset(atMatch[1]!, at);
        reset = `, Reset ${atMatch[1]!.trim()}`;
      } catch {
        // Unbekanntes Format: Ersatzfrist unten.
      }
    }
  }
  until ??= new Date(at.getTime() + LIMITS.quotaStopFallbackMin * 60_000);
  return { reason: `${sentence}${reset}`, until: until.toISOString() };
}

/** Ein laufender Kontingent-Abbruch macht den Topf „gesperrt“, mit Grund und Reset. */
export function withStops(a: Assessment, id: PoolId, stops: QuotaStop[], now: Date): Assessment {
  const stop = stops
    .filter((s) => s.pool === id && Date.parse(s.until) > now.getTime())
    .sort((x, y) => Date.parse(y.until) - Date.parse(x.until))[0];
  if (!stop) return a;
  return { state: "gesperrt", pace: a.pace, reason: `Worker brach ab (${stop.reason}), frei ab ${formatTime(stop.until)}` };
}

const SEVERITY: Record<State, number> = { ziehen: 0, normal: 1, bremsen: 2, gesperrt: 3, unbekannt: 4 };

/** Zustand des Topfs; mit `sharedLong` gilt der strengere der beiden Zustände. */
export function assess(pool: Pool, now: Date): Assessment {
  if (pool.blockedReason) return { state: "gesperrt", reason: pool.blockedReason };
  if (pool.error) return { state: "unbekannt", reason: pool.error };
  if (!pool.long) return { state: "unbekannt", reason: "keine Daten" };
  const own = assessWindow(pool.long, pool.session, now);
  if (!pool.sharedLong) return own;
  const shared = assessWindow(pool.sharedLong, undefined, now);
  return SEVERITY[shared.state] > SEVERITY[own.state] ? { state: shared.state, pace: own.pace, reason: `Abo-Woche: ${shared.reason}` } : own;
}

function assessWindow(longRaw: Window, sessionRaw: Window | undefined, now: Date): Assessment {
  const long = effectiveWindow(longRaw, now);
  const session = sessionRaw && effectiveWindow(sessionRaw, now);
  const pace = paceOf(long, now);
  if (session && session.usedPct >= LIMITS.sessionBlockPct) {
    return { state: "gesperrt", pace, reason: `5-h-Fenster zu ${fmtPct(session.usedPct)} voll, frei ab ${formatTime(session.resetsAt)}` };
  }
  if (long.usedPct >= LIMITS.longBlockPct) {
    return { state: "gesperrt", pace, reason: `Limit aufgebraucht, frei ab ${formatTime(long.resetsAt)}` };
  }
  if (pace > LIMITS.paceFast) return { state: "bremsen", pace, reason: `${pace} Punkte schneller als der Plan` };
  const hoursLeft = (Date.parse(long.resetsAt) - now.getTime()) / HOUR;
  if (pace < LIMITS.paceSlow && hoursLeft < LIMITS.pullWithinHours) {
    return { state: "ziehen", pace, reason: `${fmtPct(100 - long.usedPct)} verfallen in ${Math.round(hoursLeft)} h` };
  }
  if (long.lengthMin <= LIMITS.pullEarlyMaxWindowMin && pace < LIMITS.pullEarlyPace && elapsedPctOf(long, now) >= LIMITS.pullEarlyElapsedPct) {
    return { state: "ziehen", pace, reason: `${-pace} Punkte hinter dem Plan, ${fmtPct(100 - long.usedPct)} noch frei bis ${formatTime(long.resetsAt)}` };
  }
  return { state: "normal", pace, reason: pace < 0 ? `${-pace} Punkte Reserve` : "im Plan" };
}

// ---------------------------------------------------------------------------
// Antigravity: `agy -p "/quota"` liefert TSV, z. B.
//   Gemini Models	Weekly Limit Remaining	79%	2026-11-30T22:33:09Z
// Ein Fenster, das noch nicht begonnen hat (nach einem Reset vor der ersten Nutzung), meldet als Reset die
// Unix-Epoche, z. B. „Claude and GPT models	Weekly Limit Remaining	100%	1970-01-01T00:00:00Z“.

/** Reset-Angaben davor gelten als „Fenster noch nicht begonnen“ (Epoche statt echter Zeit). */
const NO_RESET_BEFORE = Date.UTC(2000, 0, 1);

export function parseAgyQuota(text: string, asOf: Date): Pool[] {
  const pools = new Map<PoolId, Pool>();
  for (const line of text.split("\n")) {
    const [group, label, pct, reset] = line.split("\t").map((c) => c.trim());
    if (!group || !label || !pct || !reset) continue;
    const id: PoolId | undefined = /gemini/i.test(group) ? "gemini" : /claude|gpt/i.test(group) ? "agy-claude" : undefined;
    const value = /^(\d+(?:\.\d+)?)\s*%$/.exec(pct)?.[1];
    const resetMs = Date.parse(reset);
    if (!id || value === undefined || Number.isNaN(resetMs)) continue;
    const lengthMin = /five.?hour|5.?h/i.test(label) ? SESSION_MIN : /week/i.test(label) ? WEEK_MIN : undefined;
    if (!lengthMin) continue;
    const usedPct = /remaining/i.test(label) ? 100 - Number(value) : Number(value);
    const pool = pools.get(id) ?? { id, asOf: asOf.toISOString() };
    // Wie bei claude /usage ohne Reset: Ein noch nicht begonnenes Fenster zählt voll ab jetzt. Sonst rechnete
    // effectiveWindow von 1970 aus wochenweise vor und erfände einen Reset am Donnerstag 00:00 UTC.
    const notStarted = resetMs < NO_RESET_BEFORE;
    const resetsAt = new Date(notStarted ? asOf.getTime() + lengthMin * 60_000 : resetMs).toISOString();
    if (notStarted) pool.note = [pool.note, `${lengthMin === SESSION_MIN ? "5-h-Fenster" : "Wochenfenster"} noch nicht begonnen`].filter(Boolean).join(", ");
    pool[lengthMin === SESSION_MIN ? "session" : "long"] = { usedPct, resetsAt, lengthMin };
    pools.set(id, pool);
  }
  if (pools.size === 0) throw new Error(`Ausgabe von agy /quota nicht erkannt: ${firstLine(text)}`);
  return [...pools.values()];
}

// ---------------------------------------------------------------------------
// Claude Code: `claude -p "/usage"` liefert Text, z. B.
//   Current session: 32% used · resets Nov 24, 5:20pm (UTC)
//   Current week (all models): 66% used · resets Nov 25, 8pm (UTC)

// Seit 12/2026 steht zwischen Verbrauch und Reset der Stand im Fenster:
//   Current session: 38% used · 4h 19m of 5h · resets Dec 16, 11pm (UTC)
//   Current week (all models): 5% used · day 1 of 7 · resets Dec 23, 8pm (UTC)

const USAGE_LINE = /^\s*Current (session|week \(([^)]+)\)):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·(?!\s*resets\b)[^·]*)*(?:\s*·\s*resets\s+(.+?))?\s*$/i;

/**
 * Zwei Töpfe aus einer Ausgabe: `claude` (Woche „all models“) und `claude-fable` (Woche „Fable“).
 * Fable zählt auch auf das 5-h-Fenster und die Woche „all models“ des Abos.
 */
export function parseClaudeUsage(text: string, now: Date): [Pool, Pool] {
  const pool: Pool = { id: "claude", asOf: now.toISOString() };
  const fable: Pool = { id: "claude-fable", asOf: now.toISOString() };
  const extra: string[] = [];
  for (const line of text.split("\n")) {
    const m = USAGE_LINE.exec(line);
    if (!m) continue;
    const [, kind = "", scope, pct = "0", reset] = m;
    const usedPct = Number(pct);
    const isSession = kind.toLowerCase() === "session";
    const lengthMin = isSession ? SESSION_MIN : WEEK_MIN;
    // Ohne Reset-Angabe (Fenster noch nicht begonnen) zählt ein volles Fenster ab jetzt.
    const resetsAt = reset ? parseClaudeReset(reset, now).toISOString() : new Date(now.getTime() + lengthMin * 60_000).toISOString();
    const w = { usedPct, resetsAt, lengthMin };
    if (isSession) pool.session = fable.session = w;
    else if (/all/i.test(scope ?? "")) pool.long = w;
    else if (/fable/i.test(scope ?? "")) fable.long = w;
    else extra.push(`Woche ${scope}: ${fmtPct(usedPct)}`);
  }
  if (!pool.long) throw new Error(`Ausgabe von claude /usage nicht erkannt: ${firstLine(text)}`);
  if (extra.length) pool.note = extra.join(", ");
  if (!fable.long) fable.error = "kein Fable-Limit in claude /usage";
  fable.sharedLong = pool.long;
  return [pool, fable];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET = /^(?:([a-z]{3})[a-z]*\.? (\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?$/i;

/** „Nov 25, 8pm (UTC)“, „Nov 24, 5:20pm (Europe/Berlin)“ oder „5:20pm (UTC)“ als Zeitpunkt nach `now`. */
export function parseClaudeReset(text: string, now: Date): Date {
  const m = RESET.exec(text.trim());
  if (!m) throw new Error(`Reset-Zeit nicht erkannt: ${text}`);
  const [, mon, day, hour = "0", minute = "0", ampm = "am", tz = "UTC"] = m;
  const h = (Number(hour) % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  const today = zonedParts(now, tz);
  if (!mon || !day) {
    let at = zonedTime(today.year, today.month, today.day, h, Number(minute), tz);
    if (at.getTime() <= now.getTime()) at = new Date(at.getTime() + 24 * HOUR);
    return at;
  }
  const month = MONTHS.indexOf(mon.toLowerCase());
  if (month < 0) throw new Error(`Monat nicht erkannt: ${text}`);
  let at = zonedTime(today.year, month, Number(day), h, Number(minute), tz);
  // Jahreswechsel: „Jan 2“ im Dezember liegt im nächsten Jahr.
  if (at.getTime() < now.getTime() - 2 * 24 * HOUR) at = zonedTime(today.year + 1, month, Number(day), h, Number(minute), tz);
  return at;
}

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month") - 1, day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Wandzeit in `timeZone` → Zeitpunkt (auf die Minute genau, ohne Sonderfälle in der Umstellungsstunde). */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month, day, hour, minute);
  const p = zonedParts(new Date(guess), timeZone);
  const offset = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - guess;
  return new Date(guess - offset);
}

// ---------------------------------------------------------------------------
// Codex: Jede Session schreibt `rate_limits` in ihr JSONL, z. B.
//   {"primary":{"used_percent":1.0,"window_minutes":43200,"resets_at":1797808285},"secondary":null,"plan_type":"free"}

type CodexWindow = { used_percent?: number; window_minutes?: number; resets_at?: number };
type CodexLimits = { limit_id?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null; plan_type?: string | null; rate_limit_reached_type?: string | null };

/** Letzte `rate_limits` aus einem Codex-Session-Log, oder undefined, wenn keine drinsteht. */
export function parseCodexLog(jsonl: string, asOf: Date): Pool | undefined {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line?.includes('"rate_limits"')) continue;
    let limits: CodexLimits | undefined;
    try {
      limits = findKey(JSON.parse(line), "rate_limits") as CodexLimits | undefined;
    } catch {
      continue;
    }
    if (!limits || (limits.limit_id && limits.limit_id !== "codex")) continue;
    const pool = codexPool(limits, asOf, "log");
    if (pool) return pool;
  }
  return undefined;
}

type LiveWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
type LiveLimits = {
  limitId?: string | null;
  primary?: LiveWindow | null;
  secondary?: LiveWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
};

export function parseCodexRateLimits(result: {
  rateLimits?: LiveLimits;
  rateLimitsByLimitId?: Record<string, LiveLimits> | null;
  ordinaryUsageAllowed?: boolean | null;
}, asOf: Date): Pool | undefined {
  const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
  const convert = (w?: LiveWindow | null) => w ? {
    used_percent: w.usedPercent, window_minutes: w.windowDurationMins ?? undefined, resets_at: w.resetsAt ?? undefined,
  } : null;
  const pool = limits && (!limits.limitId || limits.limitId === "codex") ? codexPool({
    primary: convert(limits.primary), secondary: convert(limits.secondary), plan_type: limits.planType,
    rate_limit_reached_type: limits.rateLimitReachedType,
  }, asOf, "live") : undefined;
  if (result.ordinaryUsageAllowed === false || limits?.spendControlReached) {
    return { id: "codex", asOf: asOf.toISOString(), ...pool, blockedReason: "Codex meldet eine Kontingentsperre" };
  }
  return pool;
}

function codexPool(limits: CodexLimits, asOf: Date, source: "live" | "log"): Pool | undefined {
  const windows = [limits.primary, limits.secondary]
    .flatMap((w) => {
      if (!w || typeof w.used_percent !== "number" || !Number.isFinite(w.used_percent) || w.used_percent < 0 ||
          typeof w.window_minutes !== "number" || !(w.window_minutes > 0) || typeof w.resets_at !== "number") return [];
      const reset = new Date(w.resets_at * 1000);
      if (!Number.isFinite(reset.getTime())) return [];
      return [{ usedPct: w.used_percent, resetsAt: reset.toISOString(), lengthMin: w.window_minutes }];
    })
    .sort((a, b) => a.lengthMin - b.lengthMin);
  const long = windows.at(-1);
  if (!long && (source === "log" || !limits.rate_limit_reached_type)) return undefined;
  const pool: Pool = { id: "codex", asOf: asOf.toISOString(), long };
  if (windows.length > 1) pool.session = windows[0];
  const origin = source === "live" ? "Codex live" : `Stand letzte Codex-Session ${formatTime(pool.asOf)}`;
  const notes = [limits.plan_type && `Plan ${limits.plan_type}`, origin];
  if (limits.rate_limit_reached_type) {
    const reason = `Limit erreicht (${limits.rate_limit_reached_type})`;
    if (source === "log" && long) long.usedPct = Math.max(long.usedPct, 100);
    else pool.blockedReason = reason;
    notes.push(reason);
  }
  pool.note = notes.filter(Boolean).join(", ");
  return pool;
}

function findKey(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  if (key in value && (value as Record<string, unknown>)[key]) return (value as Record<string, unknown>)[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key);
    if (found) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Ausgabe

const TIME = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  weekday: "short",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatTime(iso: string): string {
  return TIME.format(new Date(iso)).replaceAll(",", "");
}

function fmtPct(n: number): string {
  return `${Math.round(n)} %`;
}

function fmtWindow(w: Window | undefined, now: Date): string {
  if (!w) return "–";
  const e = effectiveWindow(w, now);
  const days = Math.round(e.lengthMin / (24 * 60));
  return e.lengthMin === WEEK_MIN || e.lengthMin === SESSION_MIN ? fmtPct(e.usedPct) : `${fmtPct(e.usedPct)} (${days} T)`;
}

export function formatTable(pools: Pool[], now: Date, stops: QuotaStop[] = []): string {
  const rows = [["Topf", "5 h", "Lang", "Tempo", "Reset lang", "Zustand"]];
  const notes: string[] = [];
  for (const pool of pools) {
    const a = withStops(assess(pool, now), pool.id, stops, now);
    const long = pool.long && effectiveWindow(pool.long, now);
    rows.push([
      POOL_INFO[pool.id].label,
      fmtWindow(pool.session, now),
      fmtWindow(pool.long, now),
      a.pace === undefined ? "–" : a.pace > 0 ? `+${a.pace}` : String(a.pace),
      long ? formatTime(long.resetsAt) : "–",
      `${a.state.toUpperCase()}: ${a.reason}`,
    ]);
    if (pool.note) notes.push(`${POOL_INFO[pool.id].label}: ${pool.note}`);
  }
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  const lines = rows.map((r) => r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]!))).join("  "));
  lines.splice(1, 0, widths.map((w) => "─".repeat(w)).join("  "));
  return [...lines, ...(notes.length ? ["", ...notes] : [])].join("\n");
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 120) || "(leer)";
}
