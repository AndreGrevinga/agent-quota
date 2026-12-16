/**
 * Kontingent-Abbrüche (reine Logik): Bricht ein Worker wegen eines Limits ab, hält `agent-quota --stop` das in
 * stops.jsonl fest. Bis zum Reset zeigt die Ampel den Topf als „gesperrt“, auch wenn die Ablesung ihn frei meldet.
 */
import { LIMITS, parseQuotaStop, POOL_IDS, type QuotaStop } from "./quota.ts";

/** Zeile für stops.jsonl. `text`: letzte Ausgabe des Workers; ohne erkennbares Limit oder Reset gilt die Ersatzfrist. */
export function stopEntry(pool: QuotaStop["pool"], text: string, at: Date): QuotaStop & { at: string } {
  const hit = parseQuotaStop(text, at);
  const fallback = new Date(at.getTime() + LIMITS.quotaStopFallbackMin * 60_000).toISOString();
  const firstLine = text.trim().split("\n")[0]?.slice(0, 120);
  return { at: at.toISOString(), pool, until: hit?.until ?? fallback, reason: hit?.reason ?? (firstLine || "Kontingent erreicht") };
}

/** Abbrüche aus stops.jsonl, deren Reset noch nicht erreicht ist; kaputte Zeilen fallen weg. */
export function stopsIn(jsonl: string, now: Date): QuotaStop[] {
  return jsonl.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const e = JSON.parse(line) as Partial<QuotaStop>;
      const pool = POOL_IDS.find((p) => p === e.pool);
      if (!pool || typeof e.until !== "string" || !(Date.parse(e.until) > now.getTime())) return [];
      return [{ pool, until: e.until, reason: typeof e.reason === "string" && e.reason ? e.reason : "Kontingent erreicht" }];
    } catch {
      return [];
    }
  });
}
