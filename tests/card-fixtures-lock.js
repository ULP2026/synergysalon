/**
 * The card-on-file integration files share fixtures: rows named zz-cof-,
 * which each file's cleanup deletes by that prefix, and the salon's one
 * no-show policy, which several of them set and put back. `npm test` runs
 * files in parallel, so one file's cleanup or policy could land in the
 * middle of another's test. Each of those files holds this Postgres advisory
 * lock for its whole run, so they take turns and every other file still runs
 * alongside.
 *
 * The lock is on a connection of its own, not one of the app's pool (three
 * connections, which the tests themselves need). If a test process dies, its
 * connection closes and the lock goes with it.
 */
import { after, before } from 'node:test';

import pg from 'pg';

// Any fixed number; it only has to be the same in every file that takes turns.
const KEY = 65065001;

/** Call at the top of a test file: holds the lock from before its first test until after its last. */
export function takeTurnsWithCardFixtures() {
  let client = null;
  before(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) return;
    client = new pg.Client({
      connectionString: url,
      ssl: url.includes('localhost') ? false : { rejectUnauthorized: false },
    });
    await client.connect();
    await client.query('SELECT pg_advisory_lock($1::bigint)', [KEY]);
  });
  after(async () => {
    if (!client) return;
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [KEY]).catch(() => {});
    await client.end().catch(() => {});
  });
}
