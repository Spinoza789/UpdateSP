import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// pg emits errors from idle connections on the pool itself. Without a listener,
// a transient database disconnect becomes an uncaught exception and stops the API.
pool.on("error", (error) => {
  console.error("[db] Idle database connection error:", error.message);
});
// The pool only listens for errors on idle connections. A connection that is checked out
// (mid-query or inside a transaction) reports a server-side disconnect on the client itself,
// for example when the database ends a session that sat idle inside a transaction. With no
// listener there, Node treats it as an uncaught error and the whole API process exits.
// Logging it here keeps the server up: the query or transaction using that connection still
// fails with its own error, and the pool discards the broken connection.
export function keepAliveOnConnectionErrors(target: { on(event: "connect", listener: (client: pg.PoolClient) => void): unknown }, label: string): void {
  target.on("connect", (client) => {
    client.on("error", (error: Error) => {
      console.error(`[db] ${label} connection lost while in use:`, error.message);
    });
  });
}
keepAliveOnConnectionErrors(pool, "Database");
export const db = drizzle(pool, { schema });

export * from "./schema";
