import { describe, expect, it } from "vitest";
import { stopEntry, stopsIn } from "./stops.ts";

const at = new Date("2026-12-16T10:00:00Z");

describe("stopEntry", () => {
  it("liest Grund und Reset aus der Ausgabe des Workers", () => {
    const e = stopEntry("gemini", "⚠ Third-party quota reached. Resets in 1h30m0s.", at);
    expect(e).toMatchObject({ at: at.toISOString(), pool: "gemini", until: "2026-12-16T11:30:00.000Z" });
    expect(e.reason).toContain("quota reached");
  });

  it("sperrt ohne erkennbares Limit eine Stunde und behält den Text als Grund", () => {
    expect(stopEntry("codex", "", at)).toMatchObject({ until: "2026-12-16T11:00:00.000Z", reason: "Kontingent erreicht" });
    expect(stopEntry("codex", "Worker hing", at).reason).toBe("Worker hing");
  });
});

describe("stopsIn", () => {
  const line = (o: object) => JSON.stringify(o);

  it("nimmt nur Abbrüche, deren Reset noch aussteht", () => {
    const jsonl = [
      line({ pool: "claude", until: "2026-12-16T09:00:00Z", reason: "alt" }),
      line({ pool: "gemini", until: "2026-12-16T12:00:00Z", reason: "neu" }),
    ].join("\n");
    expect(stopsIn(jsonl, at)).toEqual([{ pool: "gemini", until: "2026-12-16T12:00:00Z", reason: "neu" }]);
  });

  it("überspringt kaputte Zeilen und unbekannte Töpfe", () => {
    const jsonl = ["{kaputt", line({ pool: "gpt", until: "2026-12-17T00:00:00Z" }), line({ pool: "codex", until: "2026-12-17T00:00:00Z" }), ""].join("\n");
    expect(stopsIn(jsonl, at)).toEqual([{ pool: "codex", until: "2026-12-17T00:00:00Z", reason: "Kontingent erreicht" }]);
  });
});
