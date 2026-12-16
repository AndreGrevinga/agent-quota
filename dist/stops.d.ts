/**
 * Kontingent-Abbrüche (reine Logik): Bricht ein Worker wegen eines Limits ab, hält `agent-quota --stop` das in
 * stops.jsonl fest. Bis zum Reset zeigt die Ampel den Topf als „gesperrt“, auch wenn die Ablesung ihn frei meldet.
 */
import { type QuotaStop } from "./quota.ts";
/** Zeile für stops.jsonl. `text`: letzte Ausgabe des Workers; ohne erkennbares Limit oder Reset gilt die Ersatzfrist. */
export declare function stopEntry(pool: QuotaStop["pool"], text: string, at: Date): QuotaStop & {
    at: string;
};
/** Abbrüche aus stops.jsonl, deren Reset noch nicht erreicht ist; kaputte Zeilen fallen weg. */
export declare function stopsIn(jsonl: string, now: Date): QuotaStop[];
