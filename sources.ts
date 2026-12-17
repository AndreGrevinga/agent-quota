/**
 * Liest die Budget-Töpfe aus den Agenten-CLIs, mit kurzem Cache, und führt stops.jsonl. Reine Logik: quota.ts, stops.ts.
 *
 * `claude -p /usage` und `agy -p /quota` sind lokale Befehle ohne Modellaufruf.
 * Ergebnisse werden in ~/.cache/agent-quota/quota.json gehalten.
 */
import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseAgyQuota, parseClaudeUsage, parseCodexLog, parseCodexRateLimits, POOL_IDS, type Pool, type PoolId } from "./quota.ts";

type Source = "claude" | "agy" | "codex";
const SOURCE_OF: Record<PoolId, Source> = { claude: "claude", "claude-fable": "claude", gemini: "agy", "agy-claude": "agy", codex: "codex" };

type Cache = Partial<Record<Source, { fetchedAt: string; pools: Pool[] }>>;
const CACHE_FILE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "agent-quota", "quota.json");

const exec = promisify(execFile);

/** Ruft eine Agenten-CLI auf, ohne Orca-Umgebung, damit Orca keine Schein-Session anzeigt. */
function cliEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ORCA_")));
}

async function runCli(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(cmd, args, { cwd: tmpdir(), env: cliEnv(), timeout: 90_000, maxBuffer: 1 << 20 });
  return stdout;
}

async function fetchSource(source: Source): Promise<Pool[]> {
  const now = new Date();
  try {
    if (source === "claude") return parseClaudeUsage(await runCli("claude", ["-p", "/usage"]), now);
    if (source === "agy") return parseAgyQuota(await runCli("agy", ["-p", "/quota"]), now);
    return [(await readCodexLive()) ?? readCodex()];
  } catch (err) {
    const error = err instanceof Error ? err.message.split("\n")[0]! : String(err);
    const ids = POOL_IDS.filter((id) => SOURCE_OF[id] === source);
    return ids.map((id) => ({ id, asOf: now.toISOString(), error }));
  }
}

/** Nur die Kontodaten per JSON-RPC abfragen, ohne Thread oder Modellaufruf. */
async function readCodexLive(): Promise<Pool | undefined> {
  const child = spawn("codex", ["app-server"], {
    cwd: tmpdir(), env: cliEnv(), stdio: ["pipe", "pipe", "ignore"],
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
  child.once("close", () => clearTimeout(timeout));
  const lines = createInterface({ input: child.stdout });
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-quota", version: "0.1.0" } } });
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id === 1) {
        if (response.error) return undefined;
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: {} });
      } else if (response.id === 2) {
        return response.result ? parseCodexRateLimits(response.result, new Date()) : undefined;
      }
    }
  } catch {
    // Ältere CLI oder ungültige Antwort: auf Session-Log zurückfallen.
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
  return undefined;
}

/** Neueste Codex-Session mit `rate_limits`; Codex schreibt sie nur während einer Session. */
function readCodex(): Pool {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const name of readdirSync(dir).sort().reverse()) {
      if (files.length >= 20) return;
      const path = join(dir, name);
      if (depth < 3) walk(path, depth + 1);
      else if (name.endsWith(".jsonl")) files.push(path);
    }
  };
  walk(root, 0);
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const file of files) {
    const pool = parseCodexLog(readFileSync(file, "utf8"), statSync(file).mtime);
    if (pool) return pool;
  }
  throw new Error("keine Codex-Session mit rate_limits gefunden");
}

function readCache(): Cache {
  try {
    return JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Cache;
  } catch {
    return {};
  }
}

function writeCache(cache: Cache) {
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch {
    // Cache ist Komfort, kein Fehler wert.
  }
}

/** Töpfe in der Reihenfolge von `ids`; fragt nur die nötigen CLIs ab und nur, wenn der Cache älter als `maxAgeMin` ist. */
export async function loadPools(ids: readonly PoolId[], maxAgeMin = 5): Promise<Pool[]> {
  const cache = readCache();
  const sources = [...new Set(ids.map((id) => SOURCE_OF[id]))];
  const fresh = (s: Source) => {
    const entry = cache[s];
    return entry && Date.now() - Date.parse(entry.fetchedAt) < maxAgeMin * 60_000 && entry.pools.every((p) => !p.error);
  };
  await Promise.all(
    sources.filter((s) => !fresh(s)).map(async (s) => {
      cache[s] = { fetchedAt: new Date().toISOString(), pools: await fetchSource(s) };
    }),
  );
  writeCache(cache);
  return pickPools(ids, sources.flatMap((s) => cache[s]?.pools ?? []));
}

/** Genau ein Topf je ID; fehlt einer in der Ausgabe seiner CLI, gilt er als unbekannt statt zu verschwinden. */
export function pickPools(ids: readonly PoolId[], all: Pool[]): Pool[] {
  return ids.map(
    (id) => all.find((p) => p.id === id) ?? { id, asOf: new Date().toISOString(), error: `Topf ${id} fehlt in der Ausgabe der CLI` },
  );
}

// ---------------------------------------------------------------------------
// Kontingent-Abbrüche von Workern (Logik: stops.ts).

export const STOPS_FILE = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "agent-quota", "stops.jsonl");

export function readStops(): string {
  try {
    return readFileSync(STOPS_FILE, "utf8");
  } catch {
    return "";
  }
}

export function appendStop(entry: Record<string, unknown>) {
  mkdirSync(dirname(STOPS_FILE), { recursive: true });
  appendFileSync(STOPS_FILE, JSON.stringify(entry) + "\n");
}
