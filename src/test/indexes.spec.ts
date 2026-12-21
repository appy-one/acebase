import { createTempDB } from './tempdb';
import { AceBase, ID } from '..';
import { ObjectCollection } from 'acebase-core';
import { readDataSet } from './dataset';
import { DataIndex, FullTextIndex } from '../data-index';

// TODO: MANY MORE index options to spec

describe('index', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());
    });

    afterAll(async () => {
        await removeDB();
    });

    it('can be on the root', async () => {
        // Created for issue https://github.com/appy-one/acebase/issues/67
        const index = await db.indexes.create('', 'some_property');
        expect(index.fileName).not.toContain('[undefined]');
    });

});

describe('string index', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());

        // Insert sample data from meteorites json
        const m = await readDataSet('meteorites') as any[];
        const meteorites = {} as any;
        m.forEach(m => {
            const id = ID.generate();
            meteorites[id] = {
                name: m.name,
                mass: typeof m.mass !== 'undefined' ? parseFloat(m.mass) : null,
                class: m.recclass,
                location: m.geolocation && m.geolocation.coordinates ? {
                    lat: m.geolocation.coordinates[1],
                    long: m.geolocation.coordinates[0],
                } : null,
                meta: {
                    id: m.id,
                    date: m.year ? new Date(m.year) : null,
                },
            };
        });
        await db.ref('meteorites').set(meteorites);
    }, 30000);

    it('key can contain slashes', async () => {
        // Created for issue https://github.com/appy-one/acebase/issues/67
        try {
            const index = await db.indexes.create('meteorites', 'meta/id', { include: ['meta/date'] });
        }
        catch (err) {
            fail('index key must be allowed to contain slashes');
        }

        // Try querying the subkey index:
        const results = await db.query('meteorites')
            .filter('meta/id', 'in', ['53829','463','4922']) // Sołtmany, Alessandria, Bahjoi
            .sort('meta/id')
            .get();

        expect(results.length).toBe(3);

        const meteorites = results.getValues();
        // This fails occasionally, has to be investigated:
        expect(meteorites[0].name).toBe('Alessandria');
        expect(meteorites[1].name).toBe('Bahjoi');
        expect(meteorites[2].name).toBe('Sołtmany');

        // Try adding a meteorite, index should update ok
        await db.ref('meteorites').push({
            name: 'BigRock',
            class: 'Unknown',
            meta: {
                id: 'bigrock',
                date: new Date(),
            },
        });

        // Query BigRock
        const snaps = await db.query('meteorites')
            .filter('meta/id', '==', 'bigrock')
            .get();
        expect(snaps.length).toBe(1);

    }, 60000);

    it('path can start with wildcard', async () => {
        // Created for issue https://github.com/appy-one/acebase/issues/86

        await db.indexes.create('*/media', 'timestamp');

        const postSnapshots = await db.query('*/media')
            .take(100)
            .sort('timestamp', false)
            .get();

    }, 60000);


    it('without included columns', async () => {
        // Build
        await db.indexes.create('meteorites', 'name');

        // Query with '=='
        let stats = [] as any[], hints = [] as any[];
        let snaps = await db.ref('meteorites').query()
            .filter('name', '==', 'Louisville')
            .on('stats', ev => stats.push(ev))
            .on('hints', ev => hints.push(ev))
            .get({ });

        expect(snaps.length).toEqual(1);
        // Check triggered events
        expect(hints.length).toEqual(0); // No hints because the query should have used the index
        expect(stats.length).toEqual(1); // 1 stats event for the used index
        expect(stats[0].type === 'index_query');
        expect(stats[0].source).toEqual('/meteorites/*/name');
        expect(stats[0].stats.result).toEqual(snaps.length);
        // Check query performance. NOTE: with all other tests running at the same time (in the same 1 thread), this could possibly fail!
        expect(stats[0].stats.duration).toBeLessThan(100);

        // Query with 'like'
        stats = [], hints = [];
        snaps = await db.ref('meteorites').query()
            .filter('name', 'like', 'L*')
            .on('stats', ev => stats.push(ev))
            .on('hints', ev => hints.push(ev))
            .get();

        expect(snaps.length).toEqual(48);
        expect(stats.length).toEqual(1);
        expect(stats[0].stats.result).toEqual(snaps.length);

        // Query with '!like'
        stats = [], hints = [];
        snaps = await db.ref('meteorites').query()
            .filter('name', '!like', 'L*')
            .filter('name', '!=', 'BigRock') // Might have been added by other test above
            .on('stats', ev => stats.push(ev))
            .on('hints', ev => hints.push(ev))
            .get();

        expect(snaps.length).toEqual(952);
        expect(stats.length).toEqual(1);
        expect([952, 953].includes(stats[0].stats.result)).toBeTrue(); // stats[0] will contain index stats for first filter which might have "BigRock" in the results (which are filtered out by 2nd filter)
    }, 60000);

    afterAll(async () => {
        await removeDB();
    });
});

describe('Date index', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB({ config: (options) => { options.logLevel = 'warn'; }}));
    });

    it('is built properly', async () => {
        // Created for issue https://github.com/appy-one/acebase/issues/114

        console.log('[indexing issue #114] Generating large dates collection...');

        // Generate 10K dates
        const MS_PER_DAY = 24 * 60 * 60 * 1000;
        const collection = {} as any;
        for (let i = 0; i < 10000; i++) {
            collection[ID.generate()] = { date: new Date(i * MS_PER_DAY) };
        }
        await db.ref('dates').set(collection);

        let count = await db.ref('dates').count();
        expect(count).toBe(10000);

        console.log('[indexing issue #114] Creating index..');

        // Create index
        await db.indexes.create('dates', 'date');

        console.log('[indexing issue #114] Success!');

        // Test index by querying it
        console.log('[indexing issue #117] Checking index');

        count = await db.query('dates').filter('date', '<', new Date(MS_PER_DAY * 100)).count();
        expect(count).toBe(100);

        console.log('[indexing issue #117] Check ok!');

        console.log('[issue #147] Deleting many items with query...');
        await db.query('dates').filter('date', '<', new Date(5000 * MS_PER_DAY)).remove();

        console.log('[issue #147] Query after deletion');
        count = await db.query('dates').filter('date', '>', new Date(5000 * MS_PER_DAY)).take(100).count();
        expect(count).toBe(100);

        count = await db.ref('dates').count();
        expect(count).toBe(5000);

        // console.log('[issue #147] Query while deleting more items...');
        // const deletePromise = db.query('dates').filter('date', '<', new Date(6000 * MS_PER_DAY)).remove();

        // count = await db.query('dates').filter('date', '>', new Date(6000 * MS_PER_DAY)).take(100).count();
        // expect(count).toBe(100);

        count = await db.query('dates').filter('date', 'exists').count();
        expect(count).toBe(5000);

        console.log('[issue #147] Deleting all items...');
        await db.query('dates').filter('date', 'exists').remove();

        count = await db.ref('dates').count();
        if (count > 0) {
            const snap = await db.ref('dates').get();
            const leftOvers = snap.val();
            console.error(leftOvers);
        }
        expect(count).toBe(0);

        // await deletePromise; // already done
    }, 180e6);

    afterAll(async () => {
        await removeDB();
    });
});

describe('Geo index', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());

        // Insert sample data from meteorites json
        const m = await readDataSet('meteorites') as any[];
        const meteorites = {} as any;
        m.forEach(m => {
            const id = ID.generate();
            meteorites[id] = {
                name: m.name,
                mass: typeof m.mass !== 'undefined' ? parseFloat(m.mass) : null,
                class: m.recclass,
                location: m.geolocation && m.geolocation.coordinates ? {
                    lat: m.geolocation.coordinates[1],
                    long: m.geolocation.coordinates[0],
                } : null,
                meta: {
                    id: m.id,
                    date: m.year ? new Date(m.year) : null,
                },
            };
        });
        await db.ref('meteorites').set(meteorites);

        await db.indexes.create('meteorites', 'location', { type: 'geo' });
    }, 30000);

    it('geo:nearby query', async () => {
        const amsterdam = { lat: 52.377956, long: 4.897070, radius: 10000 };
        const aachen = { long: 6.08333, lat: 50.775, radius: 10000 };
        const snaps = await db.query('meteorites').filter('location', 'geo:nearby', aachen).get();
        expect(snaps.length).toBeGreaterThan(0); //6.08333,50.775
    });

    afterAll(async () => {
        await removeDB();
    });
});

describe('Fulltext index', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());

        // Insert sample data from movies json
        const movies = await readDataSet('movies') as any[];
        await db.ref('movies').set(ObjectCollection.from(movies));

        await db.indexes.create('movies', 'description', { type: 'fulltext' });
    }, 30000);

    it('fulltext:contains query', async () => {
        const snaps = await db.query('movies').filter('description', 'fulltext:contains', 'while').get();
        expect(snaps.length).toBe(3);

        // // Match "crime", "cri"
        // snaps = await db.query('movies').filter('description', 'fulltext:contains', 'cri*').get();
        // expect(snaps.length).toBe(3);
    });

    afterAll(async () => {
        await removeDB();
    });
});

describe('Fulltext index phrases', () => {
    let db: AceBase, removeDB: () => Promise<void>;
    let index: FullTextIndex;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());

        await db.ref('texts').set({
            once: { text: 'The quick brown fox jumps over the lazy dog' },
            repeated: { text: 'Brown bread is a quick snack for the quick brown bear' },
            apart: { text: 'Brown bread, quick snacks, some brown rice and a quick tea' },
            reversed: { text: 'The fox is brown quick and lazy' },
        });
        index = await db.indexes.create('texts', 'text', { type: 'fulltext' }) as unknown as FullTextIndex;
    });

    const find = async (text: string) => {
        const snaps = await db.query('texts').filter('text', 'fulltext:contains', text).get();
        return snaps.map(snap => snap.key).sort();
    };

    it('ignores unmatched and empty quotes', async () => {
        expect(await find('quick "brown')).toEqual(['apart', 'once', 'repeated', 'reversed']);
        expect(await find('fox "lazy')).toEqual(['once', 'reversed']);
        expect(await find('"quick brown" "lazy')).toEqual(['once']);
        expect(await find('"')).toEqual([]);
        expect(await find('""')).toEqual([]);
    });

    it('ignores wildcard-only words', async () => {
        expect(await find('quick *')).toEqual(['apart', 'once', 'repeated', 'reversed']);
        expect(await find('* ?')).toEqual([]);
    });

    it('find the words next to each other, also if they occur more than once', async () => {
        expect(await find('"quick brown"')).toEqual(['once', 'repeated']);
        expect(await find('"quick brown bear"')).toEqual(['repeated']);
        expect(await find('"brown rice"')).toEqual(['apart']);
    });

    it('can be used again with the same words in another phrase', async () => {
        expect(await find('"quick brown"')).toEqual(['once', 'repeated']);
        expect(await find('"brown quick"')).toEqual(['reversed']);
        expect(await find('"quick brown" lazy')).toEqual(['once']);
    });

    it('do not share cached results with the same words without quotes', async () => {
        expect(await find('lazy dog')).toEqual(['once']);
        expect(await find('lazy quick')).toEqual(['once', 'reversed']);
        expect(await find('"lazy quick"')).toEqual([]);
        expect(await find('"fox brown"')).toEqual([]);
        expect(await find('fox brown')).toEqual(['once', 'reversed']);
    });

    const findNot = async (text: string) => {
        const snaps = await db.query('texts').filter('text', 'fulltext:!contains', text).get();
        return snaps.map(snap => snap.key).sort();
    };

    it('fulltext:!contains with a phrase only excludes texts that have the words next to each other', async () => {
        expect(await findNot('"quick brown"')).toEqual(['apart', 'reversed']);
        expect(await findNot('"brown quick"')).toEqual(['apart', 'once', 'repeated']);
        expect(await findNot('"brown rice"')).toEqual(['once', 'repeated', 'reversed']);
        expect(await findNot('"lazy quick"')).toEqual(['apart', 'once', 'repeated', 'reversed']);
    });

    it('fulltext:!contains with a one-word phrase or without quotes excludes texts with any of the words', async () => {
        expect(await findNot('"rice"')).toEqual(['once', 'repeated', 'reversed']);
        expect(await findNot('rice')).toEqual(['once', 'repeated', 'reversed']);
        expect(await findNot('rice dog')).toEqual(['repeated', 'reversed']);
        expect(await findNot('quick brown')).toEqual([]);
    });

    it('fulltext:!contains test() gives the same results as the query', async () => {
        // Live queries use test() to check if changed records match
        const texts = (await db.ref('texts').get()).val() as Record<string, { text: string }>;
        for (const text of ['rice', 'rice dog', '"quick brown"', '"brown rice" lazy', 'quick OR rice']) {
            const tested = Object.keys(texts).filter(key => index.test(texts[key], 'fulltext:!contains', text)).sort();
            expect(tested).withContext(text).toEqual(await findNot(text));
        }
    });

    afterAll(async () => {
        await removeDB();
    });
});

describe('Fulltext index live query', () => {
    let db: AceBase, removeDB: () => Promise<void>;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());

        await db.ref('texts').set({
            fox: { text: 'The quick brown fox' },
            dog: { text: 'The lazy dog' },
        });
        await db.indexes.create('texts', 'text', { type: 'fulltext' });
    });

    afterAll(async () => {
        await removeDB();
    });

    it('gets events for fulltext:!contains', async () => {
        const events = [] as string[];
        const query = db.query('texts').filter('text', 'fulltext:!contains', 'fox')
            .on('add', match => { events.push(`add ${match.ref.key}`); })
            .on('change', match => { events.push(`change ${match.ref.key}`); })
            .on('remove', match => { events.push(`remove ${match.ref.key}`); });
        const snaps = await query.get();
        expect(snaps.map(snap => snap.key)).toEqual(['dog']);

        // Wait a few ms after each update for the events to fire
        const wait = () => new Promise(resolve => setTimeout(resolve, 10));
        await db.ref('texts/cat').set({ text: 'A sleepy cat' });
        await wait();
        await db.ref('texts/dog').update({ text: 'The lazy old dog' });
        await wait();
        await db.ref('texts/dog').update({ text: 'The lazy dog sees a fox' });
        await wait();
        await db.ref('texts/fox').update({ text: 'The quick brown cat' });
        await wait();
        await query.stop();

        expect(events).toEqual(['add cat', 'change dog', 'remove dog', 'add fox']);
    });
});

describe('Index count', () => {
    let db: AceBase, removeDB: () => Promise<void>;
    let index: DataIndex;
    const TOTAL = 1000;

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());
        const items = {} as Record<string, { n: number }>;
        for (let i = 0; i < TOTAL; i++) {
            items[`item${i}`] = { n: i };
        }
        await db.ref('items').set(items);
        index = await db.indexes.create('items', 'n') as unknown as DataIndex;
    }, 60_000);

    afterAll(async () => {
        await removeDB();
    });

    it('stops counting at max, and does not cache the limited count', async () => {
        const limited = await index.count('>=', 0, { max: 10 });
        expect(limited).toBeGreaterThanOrEqual(10);
        expect(limited).toBeLessThan(TOTAL);

        // Same count without max must not return the limited (cached) count
        expect(await index.count('>=', 0)).toEqual(TOTAL);

        // A max higher than the total count returns all
        expect(await index.count('>=', 0, { max: TOTAL + 1 })).toEqual(TOTAL);
    });

    it('caches 0 counts, and invalidates them when data changes', async () => {
        expect(await index.count('==', 5000)).toEqual(0);
        expect(await index.count('==', 5000)).toEqual(0); // From cache

        await db.ref('items/item5000').set({ n: 5000 });
        expect(await index.count('==', 5000)).toEqual(1);

        await db.ref('items/item5000').remove();
        expect(await index.count('==', 5000)).toEqual(0);
    });
});

describe('Fulltext index word counts', () => {
    // Fulltext queries count the results for each word (longest word first) to determine which word
    // to query first. Counts are limited to the highest count so far, and counting stops at the first word without results
    let db: AceBase, removeDB: () => Promise<void>;
    let index: FullTextIndex;
    const TOTAL = 300;
    const hasFox = (i: number) => i % 50 === 0; // 6 records
    const hasDog = (i: number) => i % 60 === 0; // 5 records
    const keysWhere = (check: (i: number) => boolean) => Array.from({ length: TOTAL }, (_, i) => i).filter(check).map(i => `t${i}`).sort();

    beforeAll(async () => {
        ({ db, removeDB } = await createTempDB());
        const texts = {} as Record<string, { text: string }>;
        for (let i = 0; i < TOTAL; i++) {
            // "extraordinarily" is the longest and most common word
            let text = `extraordinarily long text ${i}`;
            if (hasFox(i)) { text += ' with a fox'; }
            if (hasDog(i)) { text += ' with a dog'; }
            texts[`t${i}`] = { text };
        }
        await db.ref('texts').set(texts);
        index = await db.indexes.create('texts', 'text', { type: 'fulltext' }) as unknown as FullTextIndex;
    }, 60_000);

    afterAll(async () => {
        await removeDB();
    });

    const find = async (text: string) => {
        const snaps = await db.query('texts').filter('text', 'fulltext:contains', text).get();
        return snaps.map(snap => snap.key).sort();
    };

    it('finds records when the longest word is the most common one', async () => {
        expect(await find('extraordinarily fox')).toEqual(keysWhere(hasFox));
        expect(await find('fox extraordinarily')).toEqual(keysWhere(hasFox));
        expect(await find('extraordinarily text fox dog')).toEqual(keysWhere(i => hasFox(i) && hasDog(i)));
        expect(await find('extraordinarily dog')).toEqual(keysWhere(hasDog));
    });

    it('returns no results when any word is missing', async () => {
        expect(await find('unicorn')).toEqual([]);
        expect(await find('extraordinarily unicorn fox')).toEqual([]);
        expect(await find('fox unicorns extraordinarily')).toEqual([]);
    });

    it('finds words that were missing before after they are added', async () => {
        expect(await find('extraordinarily zebra')).toEqual([]);
        await db.ref('texts/zebra').set({ text: 'an extraordinarily striped zebra' });
        expect(await find('extraordinarily zebra')).toEqual(['zebra']);
        await db.ref('texts/zebra').remove();
        expect(await find('extraordinarily zebra')).toEqual([]);
    });

    it('ignores short wildcard words by default when query options are given', async () => {
        let results = await index.query('fulltext:contains', 'f*', {});
        expect(results.length).toEqual(0);
        expect(results.hints.some(hint => hint.type === 'ignored' && hint.value === 'f*')).toBeTrue();

        results = await index.query('fulltext:contains', 'fo*', {});
        expect(Array.from(results, r => r.key).sort()).toEqual(keysWhere(hasFox));

        // Explicitly allowing 1 character wildcards
        results = await index.query('fulltext:contains', 'f*', { minimumWildcardWordLength: 1 });
        expect(Array.from(results, r => r.key).sort()).toEqual(keysWhere(hasFox));
    });
});
