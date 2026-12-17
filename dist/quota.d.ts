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
export declare const POOL_IDS: readonly ["claude", "claude-fable", "gemini", "agy-claude", "codex"];
export type PoolId = (typeof POOL_IDS)[number];
export declare const POOL_INFO: Record<PoolId, {
    label: string;
    cli: string;
}>;
export declare const SESSION_MIN: number;
export declare const WEEK_MIN: number;
/** Ein Limit-Fenster. `resetsAt` als ISO-Zeit, damit Snapshots ohne Umwandlung in JSON passen. */
export type Window = {
    usedPct: number;
    resetsAt: string;
    lengthMin: number;
};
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
export type Assessment = {
    state: State;
    pace?: number;
    reason: string;
};
export declare const LIMITS: {
    /** Tempo darüber: Topf nur noch für Kernaufgaben. */
    readonly paceFast: 10;
    /** Tempo darunter und Reset bald: Topf bekommt Zusatzarbeit. */
    readonly paceSlow: -10;
    readonly pullWithinHours: 24;
    /** Zweite Bedingung für „ziehen“: Fenster mindestens so weit vergangen (in %) … */
    readonly pullEarlyElapsedPct: 50;
    /** … und das lange Fenster höchstens so lang (Minuten): Wochenfenster ja, die 30 Tage von Codex nicht. */
    readonly pullEarlyMaxWindowMin: number;
    /** … und Tempo darunter (mehr als 25 Punkte hinter dem Plan). */
    readonly pullEarlyPace: -25;
    /** 5-h-Fenster ab hier: keine neuen Aufgaben in diesem Topf. */
    readonly sessionBlockPct: 85;
    readonly longBlockPct: 98;
    /** Neue Tickets nur in Töpfe mit mindestens so viel Rest (in %, langes Fenster), sonst gesperrt; Reviews sind davon ausgenommen. */
    readonly minRestPct: 20;
    /** Geschätzter Verbrauch eines Ticket-Workers im langen Fenster (Prozentpunkte), abgezogen vom Rest … */
    readonly ticketCostPct: 5;
    /** … für jeden Ticket-Start in diesem Topf innerhalb dieser Zeit (Minuten); so lange taucht sein Verbrauch kaum in der Ablesung auf. */
    readonly startLookbackMin: 60;
    /** Bricht ein Worker wegen Kontingent ab, ohne einen Reset zu nennen: Topf so lange (Minuten) für neue Tickets und Reviews sperren. */
    readonly quotaStopFallbackMin: 60;
};
/** Liegt der Reset in der Vergangenheit, ist das Fenster inzwischen neu: 0 % und nächster Reset. */
export declare function effectiveWindow(w: Window, now: Date): Window;
/** Anteil des Fensters, der vergangen ist, in Prozent (0 bis 100). */
export declare function elapsedPctOf(w: Window, now: Date): number;
export declare function paceOf(w: Window, now: Date): number;
/**
 * Zustand für ein neues Ticket: wie `assess`, aber ein Topf mit weniger als `LIMITS.minRestPct` Rest ist für neue
 * Tickets gesperrt. Reviews (kurz) und `--pool` wählen ohne diese Regel (ELE-207).
 * Vom Rest jedes langen Fensters geht pro Ticket-Start der letzten Stunde (`recentStarts`, je Topf) der geschätzte
 * Verbrauch eines Workers ab, damit eine Ablesung nicht mehrere Starts auf denselben knappen Topf schickt.
 * Die Abo-Woche zählt die Starts von claude und claude-fable zusammen; Fables eigene Woche nur die eigenen.
 */
export declare function assessForTicket(pool: Pool, now: Date, recentStarts?: Partial<Record<PoolId, number>>, stops?: QuotaStop[]): Assessment;
/** Ein Worker dieses Topfs brach wegen Kontingent ab; bis `until` (ISO) gehen keine neuen Tickets dorthin. */
export type QuotaStop = {
    pool: PoolId;
    until: string;
    reason: string;
};
/**
 * Erkennt in der letzten Ausgabe eines Workers einen Abbruch wegen Kontingent, z. B.
 * „⚠ Third-party quota reached. … Resets in 1h39m41s.“ (agy), „… usage limit reached · resets 3pm (Europe/Berlin)“ oder
 * „You've hit your limit · resets 3pm (UTC)“ (claude, auch „your 5-hour limit“, „your weekly limit“).
 * `at`: Zeitpunkt der Ausgabe, von dem aus „Resets in …“ zählt. Ohne erkennbaren Reset: `LIMITS.quotaStopFallbackMin`.
 */
export declare function parseQuotaStop(text: string, at: Date): {
    reason: string;
    until: string;
} | undefined;
/** Ein laufender Kontingent-Abbruch macht den Topf „gesperrt“, mit Grund und Reset. */
export declare function withStops(a: Assessment, id: PoolId, stops: QuotaStop[], now: Date): Assessment;
/** Zustand des Topfs; mit `sharedLong` gilt der strengere der beiden Zustände. */
export declare function assess(pool: Pool, now: Date): Assessment;
export declare function parseAgyQuota(text: string, asOf: Date): Pool[];
/**
 * Zwei Töpfe aus einer Ausgabe: `claude` (Woche „all models“) und `claude-fable` (Woche „Fable“).
 * Fable zählt auch auf das 5-h-Fenster und die Woche „all models“ des Abos.
 */
export declare function parseClaudeUsage(text: string, now: Date): [Pool, Pool];
/** „Nov 25, 8pm (UTC)“, „Nov 24, 5:20pm (Europe/Berlin)“ oder „5:20pm (UTC)“ als Zeitpunkt nach `now`. */
export declare function parseClaudeReset(text: string, now: Date): Date;
/** Letzte `rate_limits` aus einem Codex-Session-Log, oder undefined, wenn keine drinsteht. */
export declare function parseCodexLog(jsonl: string, asOf: Date): Pool | undefined;
type LiveWindow = {
    usedPercent: number;
    windowDurationMins: number | null;
    resetsAt: number | null;
};
type LiveLimits = {
    limitId?: string | null;
    primary?: LiveWindow | null;
    secondary?: LiveWindow | null;
    planType?: string | null;
    rateLimitReachedType?: string | null;
    spendControlReached?: boolean | null;
};
export declare function parseCodexRateLimits(result: {
    rateLimits?: LiveLimits;
    rateLimitsByLimitId?: Record<string, LiveLimits> | null;
    ordinaryUsageAllowed?: boolean | null;
}, asOf: Date): Pool | undefined;
export declare function formatTime(iso: string): string;
export declare function formatTable(pools: Pool[], now: Date, stops?: QuotaStop[]): string;
export {};
