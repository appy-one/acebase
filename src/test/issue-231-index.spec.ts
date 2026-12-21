import { AceBase, ID } from '..';
import { rm } from 'fs/promises';
import { TEMP_DB_PATH } from './tempdb';

// This test takes about a minute, only run it if LONG_RUNNING_TESTS=true
const LONG_RUNNING_TEST_ENABLED = process.env.LONG_RUNNING_TESTS === 'true';

describe('issue #231 (index)', () => {
    // Bug: removing a large indexed collection failed with "DEV ERROR: unable to process operations because
    // tree was rebuilt, and that didn't help?! --> Can't remove key '...': leaf is now empty and parent node
    // has only 1 entry, tree will have to be rebuilt".
    // When an index update failed, the index was rebuilt, but the index lock was released before the update
    // was retried. All other pending updates (1 per removed child) then went first, shrinking the rebuilt
    // tree until removing the key failed in the same way again. Also, the index lock was never released
    // after that error, causing all following index updates to fail too.

    const CHILD_COUNT = 50_000;

    (LONG_RUNNING_TEST_ENABLED ? it : xit)('can remove a large indexed collection', async () => {
        // Don't use ipc 'socket' (createTempDB does): it currently causes some index removals to go missing,
        // which is a different issue
        const dbname = 'test-issue-231-index-' + ID.generate();
        const db = new AceBase(dbname, { storage: { path: TEMP_DB_PATH }, logLevel: 'warn' });
        await db.ready();
        try {
            await db.indexes.create('things', 'name');

            const batchSize = 10_000;
            for (let i = 0; i < CHILD_COUNT; i += batchSize) {
                const things = {} as Record<string, { name: string }>;
                for (let j = i; j < i + batchSize; j++) {
                    things[ID.generate()] = { name: `thing ${j}` };
                }
                await db.ref('things').update(things);
            }
            expect(await db.query('things').filter('name', '==', 'thing 9891').count()).toEqual(1);

            await db.ref('things').remove();

            expect((await db.ref('things').get()).exists()).toBeFalse();
            expect(await db.query('things').filter('name', 'like', 'thing *').count()).toEqual(0);

            // Index must still be usable
            await db.ref('things').push({ name: 'new thing' });
            expect(await db.query('things').filter('name', '==', 'new thing').count()).toEqual(1);
        }
        finally {
            await db.close();
            await rm(`${TEMP_DB_PATH}/${dbname}.acebase`, { recursive: true, force: true, maxRetries: 10 });
        }
    }, 600_000);
});
