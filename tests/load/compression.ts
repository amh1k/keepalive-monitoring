// Compresses one full day of the synthetic history the way the migration's policy does, reports the ratio,
// and unpacks it again so that later steps find the same database.
import { CPU_MODES, assertMemory, buildInfo, query, setLimits } from "./stack.ts";
import { history, SYNTHETIC } from "./seed.ts";
import { message, save, stamp } from "./step.ts";

export async function compression(o: { results: string; log: (s: string) => void }): Promise<Record<string, unknown>> {
  const id = `${stamp()}-compression`;
  const out: Record<string, unknown> = { schema: 1, kind: "compression", id, status: "error", error: null, startedAt: Date.now(), synthetic: true };
  const tables: Record<string, unknown> = {};
  out.tables = tables;
  let packed: string | null = null;
  const unpack = async () => {
    if (packed) await query("SELECT decompress_chunk($1::regclass)", [packed]);
    packed = null;
  };
  try {
    assertMemory();
    await setLimits(CPU_MODES.burst);
    out.build = await buildInfo();
    const h = await history();
    if (!h) throw new Error("no history: npm run load:seed first");
    for (const table of ["check_results", "rounds"]) {
      const [chunk] = await query<{ name: string; from: Date; to: Date }>(`
        SELECT format('%I.%I', chunk_schema, chunk_name) AS name, range_start AS from, range_end AS to FROM timescaledb_information.chunks
        WHERE hypertable_name = $1 AND NOT is_compressed AND range_start >= $2 AND range_end <= $3 ORDER BY range_start LIMIT 1`, [table, h.from, h.to]);
      if (!chunk) throw new Error(`no full day of history in ${table}: seed at least 2 days`);
      const [count] = await query(`SELECT count(*)::int AS rows${table === "check_results" ? `, count(*) FILTER (WHERE probe_version = '${SYNTHETIC}')::int AS synthetic` : ""} FROM ${chunk.name}`);
      const began = Date.now();
      packed = chunk.name;
      await query("SELECT compress_chunk($1::regclass)", [chunk.name]);
      const seconds = (Date.now() - began) / 1000;
      const [s] = await query(`
        SELECT before_compression_total_bytes::float AS before, after_compression_total_bytes::float AS after
        FROM chunk_compression_stats($1::regclass) WHERE format('%I.%I', chunk_schema, chunk_name) = $2`, [table, chunk.name]);
      tables[table] = {
        chunk: chunk.name, from: chunk.from, to: chunk.to, ...count, beforeBytes: s.before, afterBytes: s.after, ratio: Math.round((s.before / s.after) * 10) / 10,
        bytesPerRowBefore: Math.round(s.before / count.rows), bytesPerRowAfter: Math.round((s.after / count.rows) * 10) / 10, seconds,
      };
      o.log(`  ${table}: ${count.rows} rows, ${Math.round(s.before / 1e6)} MB to ${Math.round(s.after / 1e6)} MB in ${seconds.toFixed(1)} s (synthetic data)`);
      await unpack();
    }
    out.status = "complete";
  } catch (e) {
    out.error = message(e);
    await unpack().catch((u) => { out.undoError = message(u); });
  }
  out.finishedAt = Date.now();
  save(o.results, `${id}.json`, out);
  o.log(`  ${id}: ${out.status}${out.error ? ` (${out.error})` : ""}`);
  return out;
}
