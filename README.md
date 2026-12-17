# agent-quota

Budget-Ampel für die Agenten-CLIs auf dieser Maschine: Claude Code (Abo, dazu Fable), Antigravity (`agy`, Gemini und Claude über Google) und Codex. Sie zeigt je Topf, wie viel verbraucht ist und ob er zusätzliche Arbeit bekommen soll. Koordinatoren in Crux und Elenko lesen sie, bevor sie Tickets und Reviews verteilen.

Die Ampel stammt aus Elenko (`tools/agents`). Sie hat zur Laufzeit keine Abhängigkeiten: Node ≥ 24 führt die `.ts`-Dateien direkt aus.

## Einrichten

```bash
ln -sfn "$PWD/cli.ts" ~/.local/bin/agent-quota
```

## Benutzen

```bash
agent-quota                                   # alle Töpfe mit Zustand
agent-quota --check codex --fresh             # Codex ohne Cache prüfen
agent-quota --json                            # maschinenlesbar
agent-quota --check gemini                    # Exit 0, wenn der Topf „normal“ oder „ziehen“ ist
agent-quota --check claude --allow ziehen     # Exit 0 nur, wenn der Rest bald verfällt
agent-quota --stop gemini --text "<letzte Ausgabe des Workers>"   # Abbruch wegen Kontingent festhalten
```

Tempo = verbraucht % − vergangene Zeit des langen Fensters %. Die Zustände:

- **ziehen**: deutlich hinter dem Plan und der Rest verfällt bald. Diesem Topf zusätzliche Arbeit geben.
- **normal**: im Plan.
- **bremsen**: mehr als 10 Punkte vor dem Plan. Nur noch das Nötige.
- **gesperrt**: 5-h-Fenster zu 85 % voll, Limit aufgebraucht, oder ein Worker brach wegen Kontingent ab (`--stop`, gilt bis zum Reset). Nichts Neues dorthin.
- **unbekannt**: nicht auslesbar (CLI fehlt, nicht angemeldet).

Die Schwellen stehen in `LIMITS` in `quota.ts`.

## Woher die Zahlen kommen

- Claude: `claude -p /usage`, Antigravity: `agy -p /quota`. Beides sind lokale Befehle ohne Modellaufruf, dauern aber einige Sekunden. Das Ergebnis liegt fünf Minuten in `~/.cache/agent-quota/quota.json` (`--fresh` liest neu).
- Codex: `codex app-server` liefert die aktuellen Kontingente über `account/rateLimits/read` ohne Modellaufruf. Auch hier gilt der Fünf-Minuten-Cache. Scheitert die Abfrage oder dauert sie länger als zehn Sekunden, liest die Ampel die letzten `rate_limits` aus `$CODEX_HOME/sessions` (Standard `~/.codex/sessions`). Die Tabelle kennzeichnet diesen möglicherweise veralteten Stand mit „Stand letzte Codex-Session“.
- Abbrüche: `~/.local/state/agent-quota/stops.jsonl`.

## In einem anderen Projekt nutzen

```json
"devDependencies": { "agent-quota": "github:AndreGrevinga/agent-quota#<commit>" }
```

```ts
import { assess, loadPools, POOL_IDS } from "agent-quota";
```

Node führt kein TypeScript aus `node_modules` aus. Deshalb liegt die übersetzte Fassung in `dist/` im Repo, und der Import geht dorthin. Der Befehl `agent-quota` läuft weiter direkt aus `cli.ts`.

## Entwickeln

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build        # nach jeder Änderung am Quelltext: dist/ neu schreiben und mit committen
```

- `quota.ts`: reine Logik (Ausgaben der CLIs lesen, Zustand bestimmen, Tabelle), `stops.ts`: Abbrüche. Beide mit Tests.
- `sources.ts`: ruft die CLIs auf, Cache und Dateien. `cli.ts`: Befehlszeile.
- TypeScript nur mit löschbarer Syntax (keine `enum`s, keine Parameter-Properties). Kommentare und Texte auf Deutsch, Bezeichner auf Englisch.
