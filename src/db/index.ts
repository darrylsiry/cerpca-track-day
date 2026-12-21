import { mkdirSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import * as schema from "./schema";

/**
 * One Postgres schema, two ways to run it:
 *
 *  - DATABASE_URL set  → a hosted Postgres (Neon, Supabase, RDS…) through `pg`.
 *                         This is what Vercel uses.
 *  - DATABASE_URL unset → PGlite, real Postgres compiled to WASM, stored in
 *                         ./.data/pglite. Zero setup for local development; it
 *                         migrates and seeds itself on first run.
 *
 * Both drivers expose the same query builder, so the rest of the app is typed
 * against one of them.
 */
export type DB = PgliteDatabase<typeof schema>;

const globalStore = globalThis as unknown as { __trackdayDb?: Promise<DB> };

export function getDb(): Promise<DB> {
  if (!globalStore.__trackdayDb) {
    globalStore.__trackdayDb = connect().catch((err) => {
      globalStore.__trackdayDb = undefined;
      throw err;
    });
  }
  return globalStore.__trackdayDb;
}

export const usingHostedDb = () => Boolean(process.env.DATABASE_URL);

/**
 * Hosted Postgres URLs usually say `sslmode=require`. The `pg` driver verifies the
 * server certificate fully for that today, and warns on every start that a future
 * version will not. Asking for `verify-full` by name keeps the strict check and
 * stops the warning, which Vercel would otherwise log as an error on each cold start.
 */
export function pinSslMode(url: string): string {
  let host = "";
  let mode: string | null = null;
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    mode = parsed.searchParams.get("sslmode");
  } catch {
    return url; // not a URL the driver will accept either; let it say so
  }
  // A database on this machine (the acceptance tests' sandbox, a developer's own Postgres) has no
  // network between it and the app, and usually no certificate.
  if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return url;
  // Anywhere else the connection is encrypted and the server's certificate is checked. A URL that
  // does not say gets that; one that asks for less is refused rather than quietly honoured.
  if (mode === null) return `${url}${url.includes("?") ? "&" : "?"}sslmode=verify-full`;
  if ((mode === "disable" || mode === "allow") && process.env.NODE_ENV !== "development")
    throw new Error(`DATABASE_URL asks for sslmode=${mode}, which sends data unencrypted or unverified. Use sslmode=verify-full.`);
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)\b/, "$1verify-full");
}

async function connect(): Promise<DB> {
  const migrationsFolder = path.join(process.cwd(), "drizzle");

  if (process.env.DATABASE_URL) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new Pool({ connectionString: pinSslMode(process.env.DATABASE_URL), max: 5 });
    // A hosted database closes idle connections when it suspends or restarts. Without a listener
    // Node treats the pool's "error" event as fatal and the whole server instance goes down with it.
    pool.on("error", (err) => console.error("[db] idle connection dropped:", err.message));
    return drizzle(pool, { schema }) as unknown as DB;
  }

  // No hosted database. On a developer's machine that means the built-in one. In production it means
  // a missing setting, and quietly starting an empty database seeded with sample administrators
  // would be the wrong way to find out. PGLITE_DIR is the explicit way to ask for the built-in
  // database outside development; a build may still load this module without a database at all.
  if (process.env.NODE_ENV === "production" && !process.env.PGLITE_DIR && process.env.NEXT_PHASE !== "phase-production-build")
    throw new Error("DATABASE_URL is not set. Set it to the hosted Postgres address, or set PGLITE_DIR to run on this machine's built-in database.");

  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const dir = process.env.PGLITE_DIR ?? path.join(process.cwd(), ".data", "pglite");
  mkdirSync(dir, { recursive: true });
  const client = new PGlite(dir);
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });

  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.organizations);
  if (n === 0) {
    const { seed } = await import("./seed");
    await seed(db);
    console.log("[db] Local database created and seeded with the CERPCA demo event.");
  }
  return db;
}

export { schema };
