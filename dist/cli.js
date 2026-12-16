#!/usr/bin/env node
/**
 * Budget-Ampel für die Agenten-CLIs. Logik und Schwellen: quota.ts, Abfrage: sources.ts.
 *
 *   agent-quota                          Tabelle aller Töpfe
 *   agent-quota --json                   maschinenlesbar
 *   agent-quota --check gemini           Exit 0, wenn der Topf „normal“ oder „ziehen“ ist
 *   agent-quota --check claude --allow ziehen   Exit 0 nur bei „ziehen“ (Rest verfällt bald)
 *   agent-quota --stop gemini --text "…quota reached. Resets in 1h39m…"   Abbruch eines Workers festhalten
 */
import { parseArgs } from "node:util";
import { assess, formatTable, formatTime, POOL_IDS, withStops } from "./quota.js";
import { appendStop, loadPools, readStops } from "./sources.js";
import { stopEntry, stopsIn } from "./stops.js";
const HELP = `Budget-Ampel für claude, agy (Gemini und Claude über Google) und codex.

  agent-quota [Optionen]

Optionen:
  --json            Ausgabe als JSON
  --check topf      Nur diesen Topf prüfen (${POOL_IDS.join(", ")}). Exit 0, wenn sein Zustand erlaubt ist,
                    sonst 1. Für Orca-Automationen: --precheck "agent-quota --check gemini"
  --allow a,b       Erlaubte Zustände für --check (Standard: normal,ziehen)
  --stop topf       Ein Worker dieses Topfs brach wegen Kontingent ab: bis zum Reset „gesperrt“
  --text ausgabe    Zu --stop: letzte Ausgabe des Workers, daraus Grund und Reset (ohne Reset: eine Stunde)
  --fresh           Cache ignorieren
  --max-age min     Cache-Alter in Minuten (Standard: 5)

Zustände: ziehen (Rest verfällt bald, Zusatzarbeit geben), normal, bremsen (schneller als der Plan),
gesperrt (5-h-Fenster oder Limit voll, oder ein Worker brach wegen Kontingent ab: bis zum Reset), unbekannt (nicht auslesbar).`;
const STATES = ["ziehen", "normal", "bremsen", "gesperrt", "unbekannt"];
function poolArg(flag, value) {
    const id = POOL_IDS.find((p) => p === value);
    if (!id)
        throw new Error(`${flag}: unbekannter Topf „${value}“ (${POOL_IDS.join(", ")})`);
    return id;
}
async function main() {
    // `pnpm quota -- --check x` reicht das `--` durch.
    const argv = process.argv.slice(2);
    const { values } = parseArgs({
        args: argv[0] === "--" ? argv.slice(1) : argv,
        options: {
            json: { type: "boolean" },
            check: { type: "string" },
            allow: { type: "string" },
            stop: { type: "string" },
            text: { type: "string" },
            fresh: { type: "boolean" },
            "max-age": { type: "string" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (values.help) {
        console.log(HELP);
        return;
    }
    const now = new Date();
    if (values.stop !== undefined) {
        const entry = stopEntry(poolArg("--stop", values.stop), values.text ?? "", now);
        appendStop(entry);
        console.log(`${entry.pool}: gesperrt bis ${formatTime(entry.until)} (${entry.reason})`);
        return;
    }
    const maxAge = values.fresh ? 0 : Number(values["max-age"] ?? 5);
    if (!Number.isFinite(maxAge) || maxAge < 0)
        throw new Error(`--max-age: keine Zahl: ${values["max-age"]}`);
    // Die Ablesung kann ein Limit übersehen, der Abbruch eines Workers nicht.
    const stops = stopsIn(readStops(), now);
    if (values.check !== undefined) {
        const id = poolArg("--check", values.check);
        const allow = (values.allow ?? "normal,ziehen").split(",").map((s) => s.trim());
        const bad = allow.find((s) => !STATES.includes(s));
        if (bad)
            throw new Error(`--allow: unbekannter Zustand „${bad}“ (${STATES.join(", ")})`);
        const [pool] = await loadPools([id], maxAge);
        const a = withStops(assess(pool, now), id, stops, now);
        const ok = allow.includes(a.state);
        console.log(`${id}: ${a.state} (${a.reason}) → ${ok ? "frei" : "überspringen"}`);
        process.exitCode = ok ? 0 : 1;
        return;
    }
    const pools = await loadPools(POOL_IDS, maxAge);
    if (values.json) {
        console.log(JSON.stringify({ now: now.toISOString(), pools: pools.map((p) => ({ ...p, assessment: withStops(assess(p, now), p.id, stops, now) })) }, null, 2));
    }
    else {
        console.log(formatTable(pools, now, stops));
    }
}
main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
});
