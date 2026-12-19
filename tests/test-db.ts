/**
 * Test databases. The schema and reference data are built once into a template database; each test worker gets
 * its own copy, and a reset drops and re-copies it (Postgres copies files; no migrations run again). Worker N uses
 * "<base>_N", so test files run in parallel without touching each other's data.
 */
import { Client } from "pg";

export const BASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://wakeel:wakeel@localhost:5432/wakeel_test";
export const WORKERS = Math.max(1, Math.min(4, Number(process.env.TEST_WORKERS ?? 4)));

const withDb = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};
export const baseName = () => new URL(BASE_URL).pathname.slice(1);
export const templateName = () => `${baseName()}_tmpl`;
export const workerName = (n: string | number) => `${baseName()}_${n}`;
export const urlFor = (name: string) => withDb(BASE_URL, name);
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Runs statements against the maintenance database (to create and drop test databases). */
export async function admin(sql: string[]) {
  const c = new Client({ connectionString: withDb(BASE_URL, "postgres") });
  await c.connect();
  try {
    for (const s of sql) {
      // A database can briefly be in use by a Postgres background process (autovacuum) or a connection that is
      // still closing; wait and try again rather than forcing (the test role may not stop system processes).
      for (let attempt = 1; ; attempt++) {
        try {
          await c.query(s);
          break;
        } catch (e) {
          if ((e as { code?: string }).code !== "55006" || attempt >= 50) throw e;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  } finally {
    await c.end();
  }
}

export const dropSql = (name: string) => `DROP DATABASE IF EXISTS ${ident(name)}`;
export const copySql = (name: string) => `CREATE DATABASE ${ident(name)} TEMPLATE ${ident(templateName())}`;

export async function exists(name: string) {
  const c = new Client({ connectionString: withDb(BASE_URL, "postgres") });
  await c.connect();
  try {
    return ((await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount ?? 0) > 0;
  } finally {
    await c.end();
  }
}
