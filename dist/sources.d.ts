import { type Pool, type PoolId } from "./quota.ts";
/** Töpfe in der Reihenfolge von `ids`; fragt nur die nötigen CLIs ab und nur, wenn der Cache älter als `maxAgeMin` ist. */
export declare function loadPools(ids: readonly PoolId[], maxAgeMin?: number): Promise<Pool[]>;
/** Genau ein Topf je ID; fehlt einer in der Ausgabe seiner CLI, gilt er als unbekannt statt zu verschwinden. */
export declare function pickPools(ids: readonly PoolId[], all: Pool[]): Pool[];
export declare const STOPS_FILE: string;
export declare function readStops(): string;
export declare function appendStop(entry: Record<string, unknown>): void;
