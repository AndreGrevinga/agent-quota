import { describe, expect, it } from "vitest";
import { assess, assessForTicket, effectiveWindow, formatTable, paceOf, parseAgyQuota, parseClaudeReset, parseClaudeUsage, parseCodexLog, parseCodexRateLimits, parseQuotaStop, SESSION_MIN, WEEK_MIN, withStops, type Pool } from "./quota.ts";

const NOW = new Date("2026-11-24T14:00:00Z");
const iso = (s: string) => new Date(s).toISOString();

describe("parseAgyQuota", () => {
  const TSV = [
    "Gemini Models\tWeekly Limit Remaining\t79%\t2026-11-30T22:33:09Z",
    "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-11-24T18:12:36Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-01T13:39:25Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t40%\t2026-11-24T18:39:25Z",
  ].join("\n");

  it("teilt in Gemini und Claude/GPT und rechnet „Remaining“ in „verbraucht“ um", () => {
    const pools = parseAgyQuota(TSV, NOW);
    expect(pools.map((p) => p.id)).toEqual(["gemini", "agy-claude"]);
    expect(pools[0]).toMatchObject({
      long: { usedPct: 21, resetsAt: iso("2026-11-30T22:33:09Z"), lengthMin: WEEK_MIN },
      session: { usedPct: 0, lengthMin: SESSION_MIN },
    });
    expect(pools[1]?.session?.usedPct).toBe(60);
  });

  it("wirft bei unbekannter Ausgabe", () => {
    expect(() => parseAgyQuota("Please log in", NOW)).toThrow(/nicht erkannt: Please log in/);
  });

  // Rohausgabe vom 2026-12-03, 10:24 UTC (ELE-207): Das Wochenfenster von Claude/GPT hatte nach dem Reset noch nicht begonnen.
  const EPOCH = [
    "Gemini Models\tWeekly Limit Remaining\t54%\t2026-12-08T12:26:43Z",
    "Gemini Models\tFive Hour Limit Remaining\t91%\t2026-12-03T15:16:52Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t69%\t2026-12-03T13:00:48Z",
  ].join("\n");
  const AT = new Date("2026-12-03T10:24:00Z");

  it("Epoch-Reset: Fenster noch nicht begonnen, zählt voll ab der Ablesung", () => {
    const agy = parseAgyQuota(EPOCH, AT).find((p) => p.id === "agy-claude")!;
    expect(agy.long).toEqual({ usedPct: 0, resetsAt: iso("2026-12-10T10:24:00Z"), lengthMin: WEEK_MIN });
    expect(agy.session).toEqual({ usedPct: 31, resetsAt: iso("2026-12-03T13:00:48Z"), lengthMin: SESSION_MIN });
    expect(agy.note).toBe("Wochenfenster noch nicht begonnen");
    // Nicht mehr der erfundene Donnerstag 00:00 UTC (Do. 10.12. 01:00), sondern eine Woche ab der Ablesung.
    expect(formatTable([agy], AT)).toContain("10.12. 11:24");
    // Voller Rest, Tempo 0: normal, auch eine Stunde später.
    expect(assess(agy, AT)).toMatchObject({ state: "normal", pace: 0 });
    expect(assess(agy, new Date("2026-12-03T11:24:00Z")).state).toBe("normal");
    expect(assessForTicket(agy, AT).state).toBe("normal");
  });

  it("Epoch-Reset im 5-h-Fenster: ebenfalls ab der Ablesung", () => {
    const pools = parseAgyQuota(EPOCH.replace("69%\t2026-12-03T13:00:48Z", "100%\t1970-01-01T00:00:00Z"), AT);
    const agy = pools.find((p) => p.id === "agy-claude")!;
    expect(agy.session).toEqual({ usedPct: 0, resetsAt: iso("2026-12-03T15:24:00Z"), lengthMin: SESSION_MIN });
    expect(agy.note).toBe("Wochenfenster noch nicht begonnen, 5-h-Fenster noch nicht begonnen");
    expect(pools.find((p) => p.id === "gemini")?.note).toBeUndefined();
  });
});

describe("parseClaudeUsage", () => {
  const TEXT = `You are currently using your subscription to power your Claude Code usage

Current session: 32% used · resets Nov 24, 5:20pm (UTC)
Current week (all models): 66% used · resets Nov 25, 8pm (UTC)
Current week (Sonnet only): 12% used · resets Nov 25, 8pm (UTC)

What's contributing to your usage?`;

  it("liest Sitzung, Woche und weitere Wochenlimits", () => {
    const [pool, fable] = parseClaudeUsage(TEXT, NOW);
    expect(pool.session).toEqual({ usedPct: 32, resetsAt: iso("2026-11-24T17:20:00Z"), lengthMin: SESSION_MIN });
    expect(pool.long).toEqual({ usedPct: 66, resetsAt: iso("2026-11-25T20:00:00Z"), lengthMin: WEEK_MIN });
    expect(pool.note).toBe("Woche Sonnet only: 12 %");
    expect(fable).toMatchObject({ id: "claude-fable", error: "kein Fable-Limit in claude /usage" });
  });

  it("macht aus dem Fable-Wochenlimit einen eigenen Topf mit dem 5-h-Fenster des Abos", () => {
    const text = TEXT.replace("Current week (Sonnet only)", "Current week (Fable)");
    const [pool, fable] = parseClaudeUsage(text, NOW);
    expect(pool.note).toBeUndefined();
    expect(fable).toEqual({
      id: "claude-fable",
      asOf: NOW.toISOString(),
      session: { usedPct: 32, resetsAt: iso("2026-11-24T17:20:00Z"), lengthMin: SESSION_MIN },
      long: { usedPct: 12, resetsAt: iso("2026-11-25T20:00:00Z"), lengthMin: WEEK_MIN },
      sharedLong: { usedPct: 66, resetsAt: iso("2026-11-25T20:00:00Z"), lengthMin: WEEK_MIN },
    });
    expect(assess(fable, NOW).state).toBe("normal");
    const voll = parseClaudeUsage(text.replace("Current session: 32%", "Current session: 90%"), NOW)[1];
    expect(assess(voll, NOW).state).toBe("gesperrt");
  });

  it("wirft ohne Wochenzeile", () => {
    expect(() => parseClaudeUsage("Invalid API key", NOW)).toThrow(/nicht erkannt/);
  });

  it("liest die Ausgabe mit Stand im Fenster zwischen Verbrauch und Reset (Rohausgabe vom 2026-12-16)", () => {
    const now = new Date("2026-12-16T22:20:00Z");
    const text = `You are currently using your subscription to power your Claude Code usage

Current session: 38% used · 4h 19m of 5h · resets Dec 16, 11pm (UTC)
Current week (all models): 5% used · day 1 of 7 · resets Dec 23, 8pm (UTC)
Current week (Fable): 4% used · resets Dec 23, 8pm (UTC)

What's contributing to your usage?`;
    const [pool, fable] = parseClaudeUsage(text, now);
    expect(pool.session).toEqual({ usedPct: 38, resetsAt: "2026-12-16T23:00:00.000Z", lengthMin: SESSION_MIN });
    expect(pool.long).toEqual({ usedPct: 5, resetsAt: "2026-12-23T20:00:00.000Z", lengthMin: WEEK_MIN });
    expect(fable.long?.usedPct).toBe(4);
  });
});

describe("assess mit sharedLong", () => {
  const week = (usedPct: number, resetsAt = "2026-11-28T02:00:00Z") => ({ usedPct, resetsAt: iso(resetsAt), lengthMin: WEEK_MIN });

  it("nimmt den strengeren Zustand: volle Abo-Woche sperrt auch Fable", () => {
    const a = assess({ id: "claude-fable", asOf: "", long: week(10), sharedLong: week(99) }, NOW);
    expect(a.state).toBe("gesperrt");
    expect(a.reason).toMatch(/^Abo-Woche: Limit aufgebraucht/);
    expect(assess({ id: "claude-fable", asOf: "", long: week(10), sharedLong: week(70) }, NOW).state).toBe("bremsen");
  });

  it("zieht nicht, wenn nur der Fable-Rest verfällt, die Abo-Woche aber normal läuft", () => {
    const fableBaldWeg = week(10, "2026-11-25T08:00:00Z");
    expect(assess({ id: "claude-fable", asOf: "", long: fableBaldWeg }, NOW).state).toBe("ziehen");
    expect(assess({ id: "claude-fable", asOf: "", long: fableBaldWeg, sharedLong: week(50) }, NOW).state).toBe("normal");
  });

  it("bleibt beim eigenen Zustand, wenn die Abo-Woche lockerer ist", () => {
    expect(assess({ id: "claude-fable", asOf: "", long: week(70), sharedLong: week(10) }, NOW)).toMatchObject({ state: "bremsen", pace: 20 });
  });
});

describe("parseClaudeReset", () => {
  it("versteht Datum mit und ohne Minuten", () => {
    expect(parseClaudeReset("Nov 25, 8pm (UTC)", NOW).toISOString()).toBe(iso("2026-11-25T20:00:00Z"));
    expect(parseClaudeReset("Nov 24, 5:20pm (UTC)", NOW).toISOString()).toBe(iso("2026-11-24T17:20:00Z"));
    expect(parseClaudeReset("Nov 25, 12am (UTC)", NOW).toISOString()).toBe(iso("2026-11-25T00:00:00Z"));
  });

  it("rechnet andere Zeitzonen um", () => {
    expect(parseClaudeReset("Nov 25, 9pm (Europe/Berlin)", NOW).toISOString()).toBe(iso("2026-11-25T20:00:00Z"));
    expect(parseClaudeReset("Jul 1, 9pm (Europe/Berlin)", new Date("2026-06-30T12:00:00Z")).toISOString()).toBe(iso("2026-07-01T19:00:00Z"));
  });

  it("nimmt ohne Datum den nächsten passenden Zeitpunkt", () => {
    expect(parseClaudeReset("5:20pm (UTC)", NOW).toISOString()).toBe(iso("2026-11-24T17:20:00Z"));
    expect(parseClaudeReset("1pm (UTC)", NOW).toISOString()).toBe(iso("2026-11-25T13:00:00Z"));
  });

  it("legt Januar-Termine im Dezember ins nächste Jahr", () => {
    expect(parseClaudeReset("Jan 2, 8pm (UTC)", new Date("2026-12-30T10:00:00Z")).toISOString()).toBe(iso("2027-01-02T20:00:00Z"));
  });
});

describe("parseCodexLog", () => {
  const line = (limits: object) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: limits } });

  it("nimmt die letzten rate_limits; Free hat nur ein 30-Tage-Fenster", () => {
    const log = [
      line({ primary: { used_percent: 0.5, window_minutes: 43200, resets_at: 1797808285 }, secondary: null, plan_type: "free" }),
      '{"type":"response_item"}',
      line({ primary: { used_percent: 1.0, window_minutes: 43200, resets_at: 1797808285 }, secondary: null, plan_type: "free" }),
      "",
    ].join("\n");
    const pool = parseCodexLog(log, NOW);
    expect(pool?.long).toEqual({ usedPct: 1, resetsAt: new Date(1797808285000).toISOString(), lengthMin: 43200 });
    expect(pool?.session).toBeUndefined();
    expect(pool?.note).toMatch(/^Plan free, Stand letzte Codex-Session/);
  });

  it("ordnet zwei Fenster nach Länge zu (Plus: 5 h und Woche)", () => {
    const pool = parseCodexLog(
      line({ primary: { used_percent: 40, window_minutes: 300, resets_at: 1795000000 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1795500000 } }),
      NOW,
    );
    expect(pool?.session?.lengthMin).toBe(300);
    expect(pool?.long?.lengthMin).toBe(10080);
  });

  it("gibt undefined ohne rate_limits", () => {
    expect(parseCodexLog('{"type":"session_meta"}\n', NOW)).toBeUndefined();
  });
});

describe("assess", () => {
  const week = (usedPct: number, resetsAt: string) => ({ usedPct, resetsAt: iso(resetsAt), lengthMin: WEEK_MIN });
  const pool = (p: Partial<Pool>): Pool => ({ id: "claude", asOf: NOW.toISOString(), ...p });

  it("Tempo: verbraucht minus vergangene Zeit", () => {
    // Reset in 3,5 Tagen: halbe Woche vorbei.
    expect(paceOf(week(70, "2026-11-28T02:00:00Z"), NOW)).toBe(20);
  });

  it("ziehen: deutlich hinter dem Plan und Reset in unter 24 h", () => {
    const a = assess(pool({ long: week(60, "2026-11-25T08:00:00Z") }), NOW);
    expect(a).toMatchObject({ state: "ziehen", reason: "40 % verfallen in 18 h" });
  });

  it("ziehen früh: Fenster zur Hälfte vorbei und mehr als 25 Punkte hinter dem Plan", () => {
    // 20 % verbraucht nach 60 % der Woche (Reset in 67,2 h): Tempo −40.
    const a = assess(pool({ long: week(20, "2026-11-27T09:12:00Z") }), NOW);
    expect(a).toMatchObject({ state: "ziehen", pace: -40 });
  });

  it("ziehen früh: Grenzfälle bei 50 % Fensterzeit und 25 Punkten", () => {
    // Genau die Hälfte vorbei (Reset in 84 h): Tempo −26 zählt, −25 nicht.
    expect(assess(pool({ long: week(24, "2026-11-28T02:00:00Z") }), NOW)).toMatchObject({ state: "ziehen", pace: -26 });
    expect(assess(pool({ long: week(25, "2026-11-28T02:00:00Z") }), NOW)).toMatchObject({ state: "normal", pace: -25 });
    // Knapp vor der Hälfte (Reset in 85 h): trotz Tempo −40 noch normal.
    expect(assess(pool({ long: week(9, "2026-11-28T03:00:00Z") }), NOW).state).toBe("normal");
  });

  it("ziehen früh gilt nur für Fenster bis 7 Tage, nicht für 30 Tage", () => {
    const month = (usedPct: number, resetsAt: string) => ({ usedPct, resetsAt: iso(resetsAt), lengthMin: 30 * 24 * 60 });
    // Je 60 % der Fensterzeit vorbei, 20 % verbraucht (Tempo −40): Woche ziehen, 30 Tage normal.
    expect(assess(pool({ long: week(20, "2026-11-27T09:12:00Z") }), NOW)).toMatchObject({ state: "ziehen", pace: -40 });
    expect(assess(pool({ long: month(20, "2026-12-06T14:00:00Z") }), NOW)).toMatchObject({ state: "normal", pace: -40 });
    // Die alte Bedingung (Reset in unter 24 h) gilt auch für 30 Tage.
    expect(assess(pool({ long: month(20, "2026-11-25T08:00:00Z") }), NOW).state).toBe("ziehen");
  });

  it("normal: 20 % verbraucht nach 30 % des Fensters", () => {
    // Reset in 117,6 h: 30 % vergangen, Tempo −10.
    expect(assess(pool({ long: week(20, "2026-11-29T11:36:00Z") }), NOW)).toMatchObject({ state: "normal", pace: -10 });
  });

  it("ziehen früh: bremsen und gesperrt haben Vorrang", () => {
    const session = { usedPct: 90, resetsAt: iso("2026-11-24T16:00:00Z"), lengthMin: SESSION_MIN };
    expect(assess(pool({ long: week(20, "2026-11-27T09:12:00Z"), session }), NOW).state).toBe("gesperrt");
    expect(assess(pool({ long: week(20, "2026-11-27T09:12:00Z"), sharedLong: week(90, "2026-11-27T09:12:00Z") }), NOW).state).toBe("bremsen");
  });

  it("normal: hinter dem Plan, aber Reset noch weit", () => {
    expect(assess(pool({ long: week(67, "2026-11-25T21:00:00Z") }), NOW).state).toBe("normal");
  });

  it("bremsen: mehr als 10 Punkte vor dem Plan", () => {
    expect(assess(pool({ long: week(23, "2026-11-30T22:33:00Z") }), NOW)).toMatchObject({ state: "bremsen", pace: 14 });
  });

  it("gesperrt: 5-h-Fenster voll oder Limit aufgebraucht", () => {
    const session = { usedPct: 90, resetsAt: iso("2026-11-24T16:00:00Z"), lengthMin: SESSION_MIN };
    expect(assess(pool({ long: week(10, "2026-11-30T14:00:00Z"), session }), NOW).state).toBe("gesperrt");
    expect(assess(pool({ long: week(99, "2026-11-26T14:00:00Z") }), NOW).state).toBe("gesperrt");
  });

  it("unbekannt: Fehler oder keine Daten", () => {
    expect(assess(pool({ error: "agy: command not found" }), NOW)).toEqual({ state: "unbekannt", reason: "agy: command not found" });
    expect(assess(pool({}), NOW).state).toBe("unbekannt");
  });

  it("ein abgelaufenes Fenster zählt als neu", () => {
    const w = week(95, "2026-11-20T12:00:00Z");
    expect(effectiveWindow(w, NOW)).toEqual({ usedPct: 0, resetsAt: iso("2026-11-27T12:00:00Z"), lengthMin: WEEK_MIN });
    // Neues Fenster mit 0 % Verbrauch und mehr als der Hälfte der Zeit vorbei: ziehen (zweite Bedingung).
    expect(assess(pool({ long: w }), NOW).state).toBe("ziehen");
  });
});

describe("assessForTicket (Mindestrest)", () => {
  const week = (usedPct: number, resetsAt: string) => ({ usedPct, resetsAt: iso(resetsAt), lengthMin: WEEK_MIN });
  const pool = (p: Partial<Pool>): Pool => ({ id: "agy-claude", asOf: NOW.toISOString(), ...p });
  // 85 % verbraucht, Reset in 2 h: für alles andere „ziehen“.
  const knapp = pool({ long: week(85, "2026-11-24T16:00:00Z") });

  it("ein fast leerer Topf ist für Tickets gesperrt, Reviews bewerten weiter mit assess", () => {
    expect(assess(knapp, NOW).state).toBe("ziehen");
    expect(assessForTicket(knapp, NOW)).toMatchObject({ state: "gesperrt", reason: "nur noch 15 % frei, zu knapp für neue Tickets (Mindestrest 20 %)" });
  });

  it("gilt für normal und bremsen genauso; genau der Mindestrest reicht", () => {
    expect(assessForTicket(pool({ long: week(81, "2026-11-24T20:00:00Z") }), NOW).state).toBe("gesperrt");
    // 84 % verbraucht, aber Woche erst halb vorbei: bremsen, mit 16 % Rest für Tickets gesperrt.
    expect(assess(pool({ long: week(84, "2026-11-28T02:00:00Z") }), NOW).state).toBe("bremsen");
    expect(assessForTicket(pool({ long: week(84, "2026-11-28T02:00:00Z") }), NOW).state).toBe("gesperrt");
    expect(assessForTicket(pool({ long: week(80, "2026-11-24T16:00:00Z") }), NOW).state).toBe("ziehen");
  });

  it("zieht pro Ticket-Start der letzten Stunde den geschätzten Verbrauch vom Rest ab", () => {
    const p = pool({ long: week(70, "2026-11-24T16:00:00Z") }); // 30 % Rest
    expect(assessForTicket(p, NOW, { "agy-claude": 2 }).state).toBe("ziehen"); // 30 − 2 × 5 = 20
    expect(assessForTicket(p, NOW, { "agy-claude": 3 })).toMatchObject({ state: "gesperrt", reason: expect.stringContaining("abzüglich 3 Ticket-Starts der letzten Stunde etwa 15 %") });
    // Starts in anderen Töpfen zählen hier nicht.
    expect(assessForTicket(p, NOW, { claude: 5, gemini: 5 }).state).toBe("ziehen");
  });

  describe("Abo-Woche: Starts von claude und claude-fable zählen gemeinsam", () => {
    const abo = (usedPct: number) => week(usedPct, "2026-11-29T11:36:00Z");
    const claude: Pool = { id: "claude", asOf: NOW.toISOString(), long: abo(70) }; // 30 % Rest in der Abo-Woche
    const fable: Pool = { id: "claude-fable", asOf: NOW.toISOString(), long: week(40, "2026-11-29T11:36:00Z"), sharedLong: abo(70) };

    it("Fable-Starts mindern den Rest des Abos", () => {
      expect(assessForTicket(claude, NOW, { claude: 1 }).state).toBe(assess(claude, NOW).state); // 30 − 5 reicht
      expect(assessForTicket(claude, NOW, { claude: 1, "claude-fable": 2 }).state).toBe("gesperrt"); // 30 − 15
    });

    it("Abo-Starts mindern die Abo-Woche von Fable, nicht Fables eigene Woche", () => {
      expect(assessForTicket(fable, NOW, { claude: 3 }).state).toBe("gesperrt"); // Abo-Woche 30 − 15
      expect(assessForTicket(fable, NOW, { claude: 3 }).reason).toContain("nur noch 30 % frei, abzüglich 3 Ticket-Starts");
      // Eigene Woche: 60 % Rest, 7 Fable-Starts (−35) wären dort noch genug, die Abo-Woche nicht.
      expect(assessForTicket({ ...fable, sharedLong: abo(0) }, NOW, { "claude-fable": 7 }).state).toBe("normal");
      expect(assessForTicket({ ...fable, sharedLong: abo(0) }, NOW, { "claude-fable": 9 }).state).toBe("gesperrt"); // 60 − 45
    });

    it("Fable mit knapper Abo-Woche ist ohne Starts gesperrt", () => {
      expect(assessForTicket({ ...fable, sharedLong: week(85, "2026-11-24T16:00:00Z") }, NOW).state).toBe("gesperrt");
    });
  });

  it("gesperrt und unbekannt bleiben, wie sie sind", () => {
    expect(assessForTicket(pool({ long: week(99, "2026-11-24T16:00:00Z") }), NOW).reason).toMatch(/Limit aufgebraucht/);
    expect(assessForTicket(pool({ error: "agy fehlt" }), NOW).state).toBe("unbekannt");
  });
});

describe("formatTable", () => {
  it("zeigt eine Zeile pro Topf mit Zustand und Hinweisen", () => {
    const table = formatTable(
      [
        { id: "claude", asOf: NOW.toISOString(), long: { usedPct: 60, resetsAt: iso("2026-11-25T08:00:00Z"), lengthMin: WEEK_MIN }, note: "Woche Sonnet only: 12 %" },
        { id: "codex", asOf: NOW.toISOString(), error: "keine Codex-Session mit rate_limits gefunden" },
      ],
      NOW,
    );
    expect(table).toContain("ZIEHEN: 40 % verfallen in 18 h");
    expect(table).toContain("Mi. 25.11. 09:00");
    expect(table).toContain("UNBEKANNT: keine Codex-Session");
    expect(table).toContain("Claude Code (Abo): Woche Sonnet only: 12 %");
  });
});

describe("parseQuotaStop (ELE-245)", () => {
  const AT = new Date("2026-12-03T08:01:24Z");

  it("erkennt die Meldung von agy samt Reset", () => {
    const text = "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 1h39m41s.\n";
    expect(parseQuotaStop(text, AT)).toEqual({ reason: "Third-party quota reached, Reset in 1h39m", until: "2026-12-03T09:41:05.000Z" });
  });

  it("erkennt ein Limit von Claude Code mit Uhrzeit", () => {
    const s = parseQuotaStop("Claude usage limit reached · resets 11am (UTC)", AT);
    expect(s).toEqual({ reason: "Claude usage limit reached, Reset 11am (UTC)", until: "2026-12-03T11:00:00.000Z" });
  });

  it("erkennt „You've hit your limit“ von Claude Code, auch mit Fenster", () => {
    expect(parseQuotaStop("You've hit your limit · resets 11am (UTC)", AT)).toEqual({ reason: "You've hit your limit, Reset 11am (UTC)", until: "2026-12-03T11:00:00.000Z" });
    expect(parseQuotaStop("You've hit your 5-hour limit · resets 11am (UTC)", AT)?.reason).toBe("You've hit your 5-hour limit, Reset 11am (UTC)");
    expect(parseQuotaStop("You've hit your weekly limit · resets Dec 7, 9pm (UTC)", AT)?.until).toBe("2026-12-07T21:00:00.000Z");
  });

  it("ohne Reset: Ersatzfrist von einer Stunde", () => {
    expect(parseQuotaStop("Error: rate limit exceeded", AT)?.until).toBe("2026-12-03T09:01:24.000Z");
  });

  it("andere Abbrüche sind kein Kontingent", () => {
    expect(parseQuotaStop("Fertig. PR #12 ist offen.", AT)).toBeUndefined();
    expect(parseQuotaStop("", AT)).toBeUndefined();
  });
});

describe("Kontingent-Abbruch sperrt den Topf bis zum Reset (ELE-245)", () => {
  const NOW = new Date("2026-12-03T08:30:00Z");
  const free: Pool = { id: "agy-claude", asOf: NOW.toISOString(), long: { usedPct: 10, resetsAt: "2026-12-07T08:00:00Z", lengthMin: WEEK_MIN } };
  const stops = [{ pool: "agy-claude" as const, until: "2026-12-03T09:41:00Z", reason: "Third-party quota reached, Reset in 1h39m" }];

  it("assessForTicket: gesperrt mit Grund, obwohl die Ablesung viel Rest zeigt", () => {
    expect(assessForTicket(free, NOW, {}, stops)).toMatchObject({ state: "gesperrt", reason: "Worker brach ab (Third-party quota reached, Reset in 1h39m), frei ab Do. 03.12. 10:41" });
  });

  it("nach dem Reset und für andere Töpfe gilt die Ablesung", () => {
    expect(assessForTicket(free, new Date("2026-12-03T09:42:00Z"), {}, stops).state).toBe("normal");
    expect(assessForTicket({ ...free, id: "gemini" }, NOW, {}, stops).state).toBe("normal");
  });

  it("die Ampel zeigt den Topf als gesperrt", () => {
    expect(withStops(assess(free, NOW), "agy-claude", stops, NOW).state).toBe("gesperrt");
    expect(formatTable([free], NOW, stops)).toContain("GESPERRT: Worker brach ab");
  });
});

describe("parseCodexRateLimits", () => {
  const primary = { usedPercent: 87, windowDurationMins: 300, resetsAt: NOW.getTime() / 1000 + 3600 };
  const secondary = { usedPercent: 20, windowDurationMins: WEEK_MIN, resetsAt: primary.resetsAt + 86400 };

  it("bevorzugt den Codex-Topf und berücksichtigt die 5-h-Sperre", () => {
    const pool = parseCodexRateLimits({
      rateLimits: { primary: secondary },
      rateLimitsByLimitId: { codex: { primary, secondary, planType: "plus" } },
    }, NOW)!;
    expect(pool.note).toBe("Plan plus, Codex live");
    expect(pool.long?.usedPct).toBe(20);
    expect(pool.session?.resetsAt).toBe(iso("2026-11-24T15:00:00Z"));
    expect(assess(pool, NOW).state).toBe("gesperrt");
  });

  it("liest auch ein einzelnes Monatsfenster", () => {
    const pool = parseCodexRateLimits({ rateLimits: { primary: { ...primary, windowDurationMins: 43200 } } }, NOW);
    expect(pool?.long?.lengthMin).toBe(43200);
    expect(pool?.session).toBeUndefined();
  });

  it("respektiert eine explizite Sperre auch ohne Messwerte", () => {
    expect(assess(parseCodexRateLimits({ ordinaryUsageAllowed: false }, NOW)!, NOW).state).toBe("gesperrt");
  });

  it("lässt bei fehlenden oder fremden Daten den Rückgriff auf Logs zu", () => {
    expect(parseCodexRateLimits({ rateLimits: { primary: { ...primary, resetsAt: null } } }, NOW)).toBeUndefined();
    expect(parseCodexRateLimits({ rateLimits: { limitId: "other", primary } }, NOW)).toBeUndefined();
  });
});
