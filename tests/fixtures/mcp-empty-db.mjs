// Prepare only an empty synthetic schema; never open or copy an operator DB.
import { strict as assert } from 'node:assert';
globalThis.fetch = async () => { throw new Error('Empty schema setup must not fetch'); };
const { initDb, getDb, closeDb } = await import('../../packages/db/dist/index.js');
await initDb();
assert.equal(getDb().prepare('SELECT COUNT(*) AS count FROM providers').get().count, 0);
assert.equal(getDb().prepare('SELECT COUNT(*) AS count FROM model_profiles').get().count, 0);
closeDb();
console.log('Owned synthetic schema closed; zero provider/model rows');
