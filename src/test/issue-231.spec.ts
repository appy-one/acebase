import { AceBase, ID } from '..';
import type { AceBaseStorage } from '../storage/binary';
import { rm } from 'fs/promises';
import { TEMP_DB_PATH } from './tempdb';

// This test takes over a minute, only run it if LONG_RUNNING_TESTS=true
const LONG_RUNNING_TEST_ENABLED = process.env.LONG_RUNNING_TESTS === 'true';

describe('issue #231', () => {
    // Bug: removing a node with a very large number of children (100k+) logged
    // "RangeError: Maximum call stack size exceeded" while collecting the record allocation
    // of the removed subtree, because all child ranges were added with `push(...ranges)`,
    // exceeding the max number of function arguments. The error was caught and logged, so
    // the remove appeared to succeed, but none of the removed records were released to the
    // Free Space Table (FST), permanently leaking the space in the database file.

    const CHILD_COUNT = 150_000; // Must exceed V8's max arguments count (~110-125k, depends on stack size)

    (LONG_RUNNING_TEST_ENABLED ? it : xit)('releases all records when removing a collection with a huge number of children', async () => {
        const dbname = 'test-issue-231-' + ID.generate();
        // Don't use ipc 'socket' (createTempDB does): the FST must be managed by this process so we can inspect it
        const db = new AceBase(dbname, { storage: { path: TEMP_DB_PATH }, logLevel: 'warn' });
        await db.ready();
        const storage = db.api.storage as AceBaseStorage;
        const freeRecords = () => storage.FST.ranges.reduce((total, range) => total + (range.end - range.start), 0);

        try {
            const batchSize = 10_000;
            for (let i = 0; i < CHILD_COUNT; i += batchSize) {
                const things = {} as Record<string, { name: string }>;
                for (let j = i; j < i + batchSize; j++) {
                    things[ID.generate()] = { name: `thing ${j}` };
                }
                await db.ref('things').update(things);
            }

            const freeBefore = freeRecords();
            const errorSpy = spyOn(storage.logger, 'error').and.callThrough();

            await db.ref('things').remove();

            expect(errorSpy).not.toHaveBeenCalled();
            expect((await db.ref('things').get()).exists()).toBeFalse();

            // Each child is stored in its own record, so at least CHILD_COUNT records must have been freed
            const freed = freeRecords() - freeBefore;
            expect(freed).toBeGreaterThanOrEqual(CHILD_COUNT);
        }
        finally {
            await db.close();
            await rm(`${TEMP_DB_PATH}/${dbname}.acebase`, { recursive: true, force: true, maxRetries: 10 });
        }
    }, 600_000);
});
