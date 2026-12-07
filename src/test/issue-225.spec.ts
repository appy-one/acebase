import { AceBase } from '..';
import { createTempDB } from './tempdb';

describe('issue #225', () => {
    // Live queries on indexed keys stopped firing events, and indexed delete queries did not delete all matching items.
    // Cause: indexes are updated by the IPC master, and IPC workers (any process when using the 'socket' IPC, which
    // createTempDB uses) kept reading their opened index file after the master had replaced it with a rebuilt one.
    // The worker's index query results were therefore based on outdated index data.
    let db: AceBase;
    let removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB({ logLevel: 'warn' }));
    });

    afterAll(async () => {
        await removeDB();
    });

    it('realtime query and indexed deletes', async () => {
        // Create indexes
        await db.indexes.create('items', 'location');
        await db.indexes.create('items', 'category');
        await db.indexes.create('items', 'status');

        const eventStats = { add: 0, change: 0, remove: 0 };

        // Setup realtime query, this opens the (empty) status index before it is rebuilt by the IPC master
        const realtimeQuery = db.query('items')
            .filter('category', '==', 'main')
            .filter('status', '==', 1)
            .on('add', () => { eventStats.add++; })
            .on('change', () => { eventStats.change++; })
            .on('remove', () => { eventStats.remove++; });

        // Get initial (no) results
        const results = await realtimeQuery.get();
        expect(results.length).toBe(0);

        /** Checks if index query results for each status match the actual data */
        const checkStatusIndex = async () => {
            const items = (await db.ref('items').get()).val() as Record<string, { status: number }>;
            for (const status of [1, 2, 3]) {
                const expected = Object.values(items).filter(item => item.status === status).length;
                const count = await db.query('items').filter('status', '==', status).count();
                expect(count).withContext(`index count for status ${status}`).toBe(expected);
            }
        };

        // Add a bunch of items, should trigger "add" events on realtime query
        const TEST_SIZE = 1000;
        const itemIds = [] as string[];
        const locations = ['Amsterdam', 'Cape Town', 'Sydney', 'Miami', 'Toronto', 'Berlin', 'Paris'];
        for (let i = 0; i < TEST_SIZE; i++) {
            const ref = await db.ref('items').push({
                location: locations[i % locations.length],
                category: 'main',
                status: 1,
            });
            itemIds.push(ref.key);
        }
        await checkStatusIndex();

        // Update every other item to status 2, should trigger 500 "remove" events on realtime query
        for (let i = 0; i < itemIds.length; i += 2) {
            await db.ref('items').child(itemIds[i]).update({
                status: 2,
            });
        }
        await checkStatusIndex();

        // Update every 3rd item to location 'Amsterdam', should trigger "change" events on realtime query
        // for items that still have status 1 and were not in Amsterdam already
        let expectedChanges = 0;
        for (let i = 0; i < itemIds.length; i += 3) {
            if (i % 2 === 1 && locations[i % locations.length] !== 'Amsterdam') {
                expectedChanges++;
            }
            await db.ref('items').child(itemIds[i]).update({
                location: 'Amsterdam',
            });
        }

        // Update every 3rd item to status 3, should trigger some more "remove" events on realtime query
        for (let i = 0; i < itemIds.length; i += 3) {
            await db.ref('items').child(itemIds[i]).update({
                status: 3,
            });
        }
        await checkStatusIndex();

        // Remove items with status 1, should trigger all remaining "remove" events on realtime query (0 results left)
        const status1Count = itemIds.filter((id, i) => i % 2 === 1 && i % 3 !== 0).length;
        await db.query('items').filter('status', '==', 1).remove();
        expect(await db.ref('items').count()).toBe(TEST_SIZE - status1Count);
        await checkStatusIndex();

        // Wait for all remove events to fire (max 10s)
        for (let i = 0; i < 100 && eventStats.remove < TEST_SIZE; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        // Stop live query
        await realtimeQuery.stop();

        expect(eventStats.add).toBe(TEST_SIZE);
        expect(eventStats.change).toBe(expectedChanges);
        expect(eventStats.remove).toBe(TEST_SIZE);
    }, 600_000);
});
