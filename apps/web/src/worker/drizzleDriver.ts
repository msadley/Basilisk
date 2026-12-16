import type {
  AsyncBatchRemoteCallback,
  AsyncRemoteCallback,
} from "drizzle-orm/sqlite-proxy";
import type { SQLocalDrizzle } from "sqlocal/drizzle";

/**
 * Normalizes a SQLocal `rows` payload for Drizzle's `sqlite-proxy` `method === "get"` contract.
 *
 * SQLocal returns `[]` when a `"get"` query matches 0 rows (and a 2D array in `execBatch`),
 * whereas `drizzle-orm/sqlite-proxy` checks `if (!row)` in `mapGetResult` and treats `[]`
 * as a matched row whose columns are all `undefined`.
 */
export function normalizeGetRows(rows: unknown): any[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    return undefined as unknown as any[];
  }
  if (Array.isArray(rows[0])) {
    return rows[0].length === 0 ? (undefined as unknown as any[]) : rows[0];
  }
  return rows;
}

export function adaptSQLocalDrizzleDrivers(
  sqlocal: Pick<SQLocalDrizzle, "driver" | "batchDriver">,
): {
  driver: AsyncRemoteCallback;
  batchDriver: AsyncBatchRemoteCallback;
} {
  const driver: AsyncRemoteCallback = async (sql, params, method) => {
    const result = await sqlocal.driver(sql, params, method);
    if (method === "get") {
      return {
        ...result,
        rows: normalizeGetRows(result.rows),
      };
    }
    return result;
  };

  const batchDriver: AsyncBatchRemoteCallback = async (queries) => {
    const results = await sqlocal.batchDriver(queries);
    return results.map((result, index) => {
      if (queries[index]?.method === "get") {
        return {
          ...result,
          rows: normalizeGetRows(result.rows),
        };
      }
      return result;
    });
  };

  return { driver, batchDriver };
}
