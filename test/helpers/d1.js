// Minimal D1 emulator on node:sqlite so the real SQL (ON CONFLICT, RETURNING, windows) is exercised in tests.
// node:sqlite is unflagged from Node 22.13. Fail with a clear message rather than a cryptic import error.
const { DatabaseSync } = await import('node:sqlite').catch(() => {
  throw new Error(`Tests need Node >= 22.13 (found ${process.version}). Set the build's Node version via .node-version or NODE_VERSION.`);
});
import { readFileSync, readdirSync } from 'node:fs';

/** skip: migration filename prefixes to leave unapplied (to simulate a database that was not migrated). */
export function makeDb({ skip = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(new URL('../../migrations/', import.meta.url)).sort().filter((n) => !skip.some((k) => n.startsWith(k)))) {
    db.exec(readFileSync(new URL(`../../migrations/${f}`, import.meta.url), 'utf8'));
  }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    _exec: () => db.prepare(sql).run(...args)
  });
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => { stmts.forEach((s) => s._exec()); return []; }
  };
}
