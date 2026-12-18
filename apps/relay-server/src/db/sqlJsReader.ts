import type { SqlJsStatic } from "sql.js";
import type { ReadonlyPreparedStatement, RelayDbReader, SqlRow } from "./sqlJsAdapter.js";

/** Inspect a database image without opening its source path or scheduling a flush. */
export function inspectSqlJsImage<T>(SQL: SqlJsStatic, bytes: Uint8Array, inspect: (db: RelayDbReader) => T): T {
  const sqlDb = new SQL.Database(bytes);
  const reader: RelayDbReader = {
    prepare(sql: string): ReadonlyPreparedStatement {
      return {
        get(...params: unknown[]) {
          const stmt = sqlDb.prepare(sql);
          try {
            stmt.bind(normalizeParams(params));
            return stmt.step() ? stmt.getAsObject() : undefined;
          } finally {
            stmt.free();
          }
        },
        all(...params: unknown[]) {
          const stmt = sqlDb.prepare(sql);
          const rows: SqlRow[] = [];
          try {
            stmt.bind(normalizeParams(params));
            while (stmt.step()) rows.push(stmt.getAsObject());
            return rows;
          } finally {
            stmt.free();
          }
        }
      };
    }
  };
  try {
    return inspect(reader);
  } finally {
    sqlDb.close();
  }
}

export function normalizeParams(params: unknown[]): (number | string | Uint8Array | null)[] {
  return params.map((value) => (value === undefined ? null : (value as number | string | Uint8Array | null)));
}
