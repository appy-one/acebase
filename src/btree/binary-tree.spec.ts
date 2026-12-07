import { BPlusTree, BinaryWriter, BinaryBPlusTree, BlacklistingSearchOperator, BinaryBPlusTreeLeafEntry } from '.';
import { DebugLogger, ID } from 'acebase-core';
import { BinaryBPlusTreeLeafEntryValue } from './binary-tree-leaf-entry-value';

describe('Unique Binary B+Tree', () => {
    // Tests basic operations of the BinaryBPlusTree implementation
    const FILL_FACTOR = 95; // AceBase uses 95% fill factor for key indexes
    const AUTO_GROW = false; // autoGrow is not used by AceBase atm
    const debug = new DebugLogger('log', 'B+Tree');
    const createBinaryTree = async () => {
        const tree = new BPlusTree(100, true);

        const bytes = [] as number[];
        await tree.toBinary(true, BinaryWriter.forArray(bytes));
        const binaryTree = new BinaryBPlusTree({ readFn: bytes, logger: debug });
        binaryTree.id = ID.generate(); // Assign an id to allow edits (is enforced by tree to make sure multiple concurrent edits to the same source are sync locked)
        binaryTree.autoGrow = AUTO_GROW;
        return binaryTree;
    };

    const rebuildTree = async (tree: BinaryBPlusTree) => {
        const bytes = [] as number[];
        const id = tree.id;
        await tree.rebuild(BinaryWriter.forArray(bytes), { fillFactor: FILL_FACTOR, keepFreeSpace: true, increaseMaxEntries: true });
        tree = new BinaryBPlusTree({ readFn: bytes, logger: debug });
        tree.id = id;
        tree.autoGrow = AUTO_GROW;
        return tree;
    };

    it('is an instance', async () => {
        const tree = await createBinaryTree();
        expect(tree).toBeInstanceOf(BinaryBPlusTree);
    });

    it('entries can added & found', async () => {
        const tree = await createBinaryTree();

        // Add 1 key
        const testRecordPointer = [1,2,3,4];
        await tree.add('key', testRecordPointer);

        // Lookup the entry & check its value
        const value = await tree.find('key') as BinaryBPlusTreeLeafEntryValue;
        expect(value).not.toBeNull();
        for (let i = 0; i < testRecordPointer.length; i++) {
            expect(value.recordPointer[i]).toEqual(testRecordPointer[i]);
        }
    });

    describe('entries', () => {

        const TEST_KEYS = 1000; // This simulates the amount of children to be added to an AceBase node
        const keys = [] as string[];
        // Create random keys
        for (let i = 0; i < TEST_KEYS; i++) {
            keys.push(ID.generate());
        }

        let tree: BinaryBPlusTree;
        beforeAll(async () => {
            // Create tree
            tree = await createBinaryTree();

            let rebuilds = 0;

            // Add keys 1 by 1
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const recordPointer = Array.from(key).map(ch => ch.charCodeAt(0)); // Fake (unique) recordpointer
                try {
                    await tree.add(key, recordPointer);
                }
                catch(err) {
                    // While the tree grows, this happens. Rebuild the tree and try again
                    rebuilds++;
                    tree = await rebuildTree(tree);
                    await tree.add(key, recordPointer); // Retry add
                }
            }

            console.log(`Created a tree with ${keys.length} entries, ${rebuilds} rebuilds were needed`);
        });

        // Lookup all added entries
        it('can be found', async () => {
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const value = await tree.find(key);
                expect(value).not.toBeNull();
            }
        });

        // Iterate the leafs from start to end, confirm the right order
        it('can be iterated in ascending order', async () => {
            let leaf = await tree.getFirstLeaf();
            expect(leaf).not.toBeNull();
            let lastEntry, count = 0;
            while (leaf) {
                for (let i = 0; i < leaf.entries.length; i++) {
                    count++;
                    const entry = leaf.entries[i];
                    if (i > 0) {
                        // key > last
                        expect(entry.key > lastEntry.key).toBeTrue();
                    }
                    lastEntry = entry;
                }
                leaf = leaf.getNext ? await leaf.getNext() : null;
            }
            expect(count).toEqual(keys.length);
        });

        // Iterate the leafs from end to start
        it('can be iterated in descending order', async () => {
            let leaf = await tree.getLastLeaf();
            expect(leaf).not.toBeNull();
            let count = 0;
            let lastEntry: BinaryBPlusTreeLeafEntry;
            while (leaf) {
                for (let i = leaf.entries.length - 1; i >= 0 ; i--) {
                    count++;
                    const entry = leaf.entries[i];
                    if (i < leaf.entries.length - 1) {
                        // key < last
                        expect(entry.key < lastEntry.key).toBeTrue();
                    }
                    lastEntry = entry;
                }
                leaf = leaf.getPrevious ? await leaf.getPrevious() : null;
            }
            expect(count).toEqual(keys.length);
        });

        describe('can be queried', () => {

            const options = { entries: true, keys: true, values: true, count: true };

            const checkResults = (
                result: Awaited<ReturnType<BinaryBPlusTree['search']>>,
                expectedKeys: string[],
                log: string
            ) => {
                log && console.log(log);
                expect(result.keyCount).toEqual(expectedKeys.length);
                expect(result.valueCount).toEqual(expectedKeys.length); // unique tree, 1 value per key
                expect(result.entries.length).toEqual(expectedKeys.length);
                expect(result.keys.length).toEqual(expectedKeys.length);
                expect(result.values.length).toEqual(expectedKeys.length);
                const allFound = expectedKeys.every(key => result.keys.includes(key));
                expect(allFound).toBeTrue();
            };

            it('with "==" operator', async () => {
                // Find first entry
                let result = await tree.search('==', keys[0], options);
                checkResults(result, [keys[0]], `== "${keys[0]}": expecting 1 result`);

                // Find a random entry
                const randomKey = keys[Math.floor(Math.random() * keys.length)];
                result = await tree.search('==', randomKey, options);
                checkResults(result, [randomKey], `== "${randomKey}": expecting 1 result`);
            });

            it('with "!=" operator', async () => {
                // Find all except 1 random entry
                const excludeIndex = Math.floor(Math.random() * keys.length);
                const excludeKey = keys[excludeIndex];
                const expectedKeys = keys.slice(0, excludeIndex).concat(keys.slice(excludeIndex+1));
                const result = await tree.search('!=', excludeKey, options);
                checkResults(result, expectedKeys, `!= "${excludeKey}": expecting ${expectedKeys.length} results`);
            });

            it('with "<" operator', async () => {
                // Find first 10 keys
                const expectedKeys = keys.slice(0, 11); // Take 11, use last as <
                const lessThanKey = expectedKeys.pop();
                const result = await tree.search('<', lessThanKey, options);
                checkResults(result, expectedKeys, `< "${lessThanKey}": expecting ${expectedKeys.length} results`);
            });

            it('with "<=" operator', async () => {
                // Find first 10 keys
                const expectedKeys = keys.slice(0, 10);
                const key = expectedKeys.slice(-1)[0];
                const result = await tree.search('<=', key, options);
                checkResults(result, expectedKeys, `<= "${key}": expecting ${expectedKeys.length} results`);
            });

            it('with ">" operator', async () => {
                // Find last 10 keys
                const expectedKeys = keys.slice(-11); // Take 11, use first as >
                const greaterThanKey = expectedKeys.shift();
                const result = await tree.search('>', greaterThanKey, options);
                checkResults(result, expectedKeys, `> "${greaterThanKey}": expecting ${expectedKeys.length} results`);
            });

            it('with ">=" operator', async () => {
                // Find last 10 keys
                const expectedKeys = keys.slice(-10);
                const result = await tree.search('>=', expectedKeys[0], options);
                checkResults(result, expectedKeys, `>= "${expectedKeys[0]}": expecting ${expectedKeys.length} results`);
            });

            it('with "like" operator', async () => {
                // All keys that start with the same 10 characters as the first key
                let str = keys[0].slice(0, 10);
                let expectedKeys = keys.filter(key => key.startsWith(str));
                let result = await tree.search('like', `${str}*`, options);
                checkResults(result, expectedKeys, `like "${str}*": expecting ${expectedKeys.length} keys to start with "${str}"`);

                // All keys that end with the same 3 last characters of the first key
                str = keys[0].slice(-3);
                expectedKeys = keys.filter(key => key.endsWith(str));
                result = await tree.search('like', `*${str}`, options);
                checkResults(result, expectedKeys, `like "*${str}": expecting ${expectedKeys.length} keys to end with "${str}"`);

                // All keys that contain the last 2 characters of the first key
                str = keys[0].slice(-2);
                expectedKeys = keys.filter(key => key.includes(str));
                result = await tree.search('like', `*${str}*`, options);
                checkResults(result, expectedKeys, `like "*${str}*": expecting ${expectedKeys.length} keys to contain "${str}"`);
            });

            it('with "between" operator', async () => {
                // Find custom range of keys
                const [startIndex, endIndex] = [Math.floor(Math.random() * (keys.length-1)), Math.floor(Math.random() * (keys.length-1))].sort((a,b) => a < b ? -1 : 1);
                const expectedKeys = startIndex === endIndex ? [keys[startIndex]] : keys.slice(startIndex, endIndex);
                const firstKey = expectedKeys[0], lastKey = expectedKeys.slice(-1)[0];

                let result = await tree.search('between', [firstKey, lastKey], options);
                checkResults(result, expectedKeys, `between "${firstKey}" and "${lastKey}": expecting ${expectedKeys.length} results`);

                result = await tree.search('between', [lastKey, firstKey], options);
                checkResults(result, expectedKeys, `between "${lastKey}" and "${firstKey}" (reversed): expecting ${expectedKeys.length} results`);
            });

            it('with "!between" operator', async () => {
                // Find custom range of keys (before and after given indexes)
                const [startIndex, endIndex] = [Math.floor(Math.random() * keys.length), Math.floor(Math.random() * keys.length)].sort((a,b) => a-b); // eg: [2,6]
                const expectedKeys = keys.filter((key, index) => index < startIndex || index > endIndex); // eg: expect [1,2, 7,8,9] for indexes 2 and 6 of keys [1,2,3,4,5,6,7,8,9]
                const firstKey = keys[startIndex], lastKey = keys[endIndex];                // eg: 3 and 6

                let result = await tree.search('!between', [firstKey, lastKey], options);
                checkResults(result, expectedKeys, `!between "${firstKey}" and "${lastKey}": expecting ${expectedKeys.length} results`);

                result = await tree.search('!between', [lastKey, firstKey], options);
                checkResults(result, expectedKeys, `!between "${lastKey}" and "${firstKey}" (reversed): expecting ${expectedKeys.length} results`);
            });

            it('with "in" operator', async () => {
                // Find 5 random keys
                const r = () => Math.floor(Math.random() * keys.length);
                const randomIndexes = [r(), r(), r(), r(), r()].reduce((indexes, index) => ((!indexes.includes(index) ? indexes.push(index) : 1), indexes), []);
                const expectedKeys = randomIndexes.map(index => keys[index]);
                const result = await tree.search('in', expectedKeys, options);
                checkResults(result, expectedKeys, `in [${expectedKeys.map(key => `"${key}"`).join(',')}]: expecting ${expectedKeys.length} results`);
            });

            it('with "!in" operator', async () => {
                // Find 5 random keys
                const r = () => Math.floor(Math.random() * keys.length);
                const randomIndexes = [r(), r(), r(), r(), r()].reduce((indexes, index) => ((!indexes.includes(index) ? indexes.push(index) : 1), indexes), []);
                const blacklistedKeys = randomIndexes.map(index => keys[index]);
                const expectedKeys = keys.reduce((allowed, key) => (!blacklistedKeys.includes(key) ? allowed.push(key) : 1) && allowed, []);
                const result = await tree.search('!in', blacklistedKeys, options);
                checkResults(result, expectedKeys, `!in [${blacklistedKeys.map(key => `"${key}"`).join(',')}]: expecting ${expectedKeys.length} results`);
            });

            it('with "exists" operator', async () => {
                // Finds all keys with a defined value, same as search("!=", undefined)
                // --> all keys in our test
                const result = await tree.search('exists', undefined, options);
                checkResults(result, keys, `exists: expecting ${keys.length} (all) results`);
            });

            it('with "!exists" operator', async () => {
                // Finds results for key with undefined value, same as search("==", undefined)
                // --> no keys in our test
                const result = await tree.search('!exists', undefined, options);
                checkResults(result, [], `!exists: expecting NO results`);
            });

            it('with BlacklistingSearchOperator', async () => {
                const keysToBlacklist = keys.filter(() => Math.random() > 0.25); // blacklist ~75%
                const expectedKeys = keys.filter(key => !keysToBlacklist.includes(key));

                const blacklisted = [] as BinaryBPlusTreeLeafEntry[];
                const op = new BlacklistingSearchOperator(entry => {
                    if (keysToBlacklist.includes(entry.key as string)) {
                        blacklisted.push(entry);
                        return entry.values; // Return all values (1) as array to be blacklisted
                    }
                });

                let result = await tree.search(op, undefined, options);
                checkResults(result, expectedKeys, `BlacklistingSearchOperator: expecting ${expectedKeys.length} results`);
                expect(blacklisted.length).toEqual(keysToBlacklist.length);

                // Run again, using the previous results as filter. This should yield the same results
                // No additional entries should have been blacklisted (blacklisted.length should remain the same!)
                const filteredOptions = { filter: result.entries };
                Object.assign(filteredOptions, options);
                result = await tree.search(op, undefined, filteredOptions);
                expect(blacklisted.length).toEqual(keysToBlacklist.length);
                checkResults(result, expectedKeys, `BlacklistingSearchOperator + filter: expecting ${expectedKeys.length} results`);

                // Run again, using blacklisted results as filter. This should yield no results
                filteredOptions.filter = blacklisted;
                result = await tree.search(op, undefined, filteredOptions);
                expect(blacklisted.length).toEqual(keysToBlacklist.length);
                checkResults(result, [], `BlacklistingSearchOperator + blacklist filter: expecting 0 results`);
            });

            it('with "matches" operator', async () => {
                const regex = /[a-z]{6}/;
                const expectedKeys = keys.filter(key => regex.test(key));
                const result = await tree.search('matches', regex, options);
                checkResults(result, expectedKeys, `matches /${regex.source}/${regex.flags}: expecting ${expectedKeys.length} results`);
            });

            it('with "!matches" operator', async () => {
                const regex = /[a-z]{6}/;
                const expectedKeys = keys.filter(key => !regex.test(key));
                const result = await tree.search('!matches', regex, options);
                checkResults(result, expectedKeys, `!matches /${regex.source}/${regex.flags}: expecting ${expectedKeys.length} results`);
            });

        });

        describe('can be queried with max option', () => {
            // The max option stops scanning once at least max values were added.
            // It is checked per leaf, so the result may contain more than max entries,
            // but it must not contain all entries of a scan that spans multiple leafs
            const MAX = 5;
            const options = { entries: true, keys: true, values: true, count: true };
            let sortedKeys: string[];
            beforeAll(() => {
                sortedKeys = keys.slice().sort();
            });

            const checkMaxResults = (result: Awaited<ReturnType<BinaryBPlusTree['search']>>, expectedKeys: string[]) => {
                // Make sure the full result set would span multiple leafs, otherwise max cannot have any effect
                expect(expectedKeys.length).toBeGreaterThan(200);
                expect(result.keyCount).toBeGreaterThanOrEqual(MAX);
                expect(result.keyCount).toBeLessThan(expectedKeys.length);
                expect(result.valueCount).toEqual(result.keyCount);
                expect(result.entries.length).toEqual(result.keyCount);
                expect(result.values.length).toEqual(result.keyCount);
                // Results must be the first entries of the full (ordered) result set
                expect(result.keys).toEqual(expectedKeys.slice(0, result.keys.length));
            };

            it('returns all results with max Infinity', async () => {
                const result = await tree.search('!=', undefined, { ...options, max: Infinity });
                expect(result.keyCount).toEqual(keys.length);
            });

            it('with "!=" operator', async () => {
                const excludeKey = sortedKeys[500];
                const expectedKeys = sortedKeys.filter(key => key !== excludeKey);
                checkMaxResults(await tree.search('!=', excludeKey, { ...options, max: MAX }), expectedKeys);
            });

            it('with "<" and "<=" operators', async () => {
                const key = sortedKeys[900];
                checkMaxResults(await tree.search('<', key, { ...options, max: MAX }), sortedKeys.slice(0, 900));
                checkMaxResults(await tree.search('<=', key, { ...options, max: MAX }), sortedKeys.slice(0, 901));
            });

            it('with ">" and ">=" operators', async () => {
                const key = sortedKeys[50];
                checkMaxResults(await tree.search('>', key, { ...options, max: MAX }), sortedKeys.slice(51));
                checkMaxResults(await tree.search('>=', key, { ...options, max: MAX }), sortedKeys.slice(50));
            });

            it('with "like" and "!like" operators', async () => {
                checkMaxResults(await tree.search('like', '*', { ...options, max: MAX }), sortedKeys);
                const prefix = sortedKeys[0].slice(0, 2); // shared by many keys (time based ids)
                const expectedKeys = sortedKeys.filter(key => key.startsWith(prefix));
                checkMaxResults(await tree.search('like', `${prefix}*`, { ...options, max: MAX }), expectedKeys);
                checkMaxResults(await tree.search('!like', 'nomatch*', { ...options, max: MAX }), sortedKeys);
            });

            it('with "in" operator', async () => {
                const searchKeys = [sortedKeys[700], sortedKeys[10], sortedKeys[300]];
                const result = await tree.search('in', searchKeys, { ...options, max: 1 });
                // max is checked after each key, so only the first (sorted) key is added
                expect(result.keys).toEqual([sortedKeys[10]]);

                const all = await tree.search('in', searchKeys, { ...options, max: 3 });
                expect(all.keys).toEqual([sortedKeys[10], sortedKeys[300], sortedKeys[700]]);
            });

            it('with "!in" operator', async () => {
                const excludeKeys = [sortedKeys[1], sortedKeys[2]];
                const expectedKeys = sortedKeys.filter(key => !excludeKeys.includes(key));
                checkMaxResults(await tree.search('!in', excludeKeys, { ...options, max: MAX }), expectedKeys);
            });

            it('with "between" operator', async () => {
                checkMaxResults(await tree.search('between', [sortedKeys[10], sortedKeys[990]], { ...options, max: MAX }), sortedKeys.slice(10, 991));
            });

            it('with "!between" operator', async () => {
                // Large lower range: scan must stop in the lower range, and skip the upper range
                let result = await tree.search('!between', [sortedKeys[800], sortedKeys[810]], { ...options, max: MAX });
                checkMaxResults(result, sortedKeys.slice(0, 800).concat(sortedKeys.slice(811)));
                expect(result.keys.every(key => key < sortedKeys[800])).toBeTrue();

                // Empty lower range: scan of the upper range must stop
                result = await tree.search('!between', [sortedKeys[0], sortedKeys[5]], { ...options, max: MAX });
                checkMaxResults(result, sortedKeys.slice(6));
            });

            it('with "matches" and "!matches" operators', async () => {
                checkMaxResults(await tree.search('matches', /./, { ...options, max: MAX }), sortedKeys);
                checkMaxResults(await tree.search('!matches', /^$/, { ...options, max: MAX }), sortedKeys);
            });

            it('with "exists" operator', async () => {
                checkMaxResults(await tree.search('exists', undefined, { ...options, max: MAX }), sortedKeys);
            });

            it('with BlacklistingSearchOperator', async () => {
                const op = new BlacklistingSearchOperator(() => undefined); // blacklist nothing
                checkMaxResults(await tree.search(op, undefined, { ...options, max: MAX }), sortedKeys);
            });

            it('with count only', async () => {
                const result = await tree.search('>=', sortedKeys[0], { count: true, max: MAX });
                expect(result.valueCount).toBeGreaterThanOrEqual(MAX);
                expect(result.valueCount).toBeLessThan(keys.length);
            });
        });

        afterAll(async () => {
            // Remove all entries
            let rebuilds = 0;
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                try {
                    await tree.remove(key);
                }
                catch(err) {
                    rebuilds++;
                    tree = await rebuildTree(tree);
                    await tree.remove(key); // Try again
                }
            }

            console.log(`Removed ${keys.length} entries from tree, ${rebuilds} rebuilds were needed`);

            // Expect the tree to be empty now
            const leafStats = await tree.getFirstLeaf({ stats: true });
            expect(leafStats.entries.length).toEqual(0);
        });
    });

    it('returns null for keys not present', async () => {
        const tree = await createBinaryTree();
        const value = await tree.find('unknown');
        expect(value).toBeNull();
    });

    it('must not accept duplicate keys', async () => {
        const tree = await createBinaryTree();
        await tree.add('unique_key', [1]);
        await expectAsync(tree.add('unique_key', [2])).toBeRejected();
    });
});

describe('Non-unique Binary B+Tree', () => {
    // Tests searching entries that have so many values that they are stored in leaf ext_data blocks,
    // which have to be loaded (async) while searching
    const debug = new DebugLogger('error', 'B+Tree');
    const KEYS = ['k1', 'k2', 'k3', 'k4', 'k5'];
    const VALUES_PER_KEY = 200;
    const recordPointer = (keyIndex: number, valueIndex: number) => [keyIndex, valueIndex & 0xff, valueIndex >> 8, 1];

    let tree: BinaryBPlusTree;
    beforeAll(async () => {
        const createTree = async (bytes: number[], id?: string) => {
            const t = new BinaryBPlusTree({ readFn: bytes, logger: debug });
            t.id = id ?? ID.generate();
            t.autoGrow = false;
            return t;
        };
        const bytes = [] as number[];
        await new BPlusTree(100, false).toBinary(true, BinaryWriter.forArray(bytes));
        tree = await createTree(bytes);

        for (let v = 0; v < VALUES_PER_KEY; v++) {
            for (let k = 0; k < KEYS.length; k++) {
                const rp = recordPointer(k, v);
                try {
                    await tree.add(KEYS[k], rp);
                }
                catch (err) {
                    // Tree needs to grow
                    const rebuilt = [] as number[];
                    await tree.rebuild(BinaryWriter.forArray(rebuilt), { fillFactor: 95, keepFreeSpace: true, increaseMaxEntries: true });
                    tree = await createTree(rebuilt, tree.id);
                    await tree.add(KEYS[k], rp);
                }
            }
        }

        // Make sure the test setup does what it is supposed to do: entries must use ext_data
        const leaf = await tree.getFirstLeaf();
        expect(leaf.entries.every(entry => typeof entry.extData === 'object')).toBeTrue();
    });

    it('loads ext_data values for "==" search', async () => {
        const result = await tree.search('==', 'k3', { entries: true, values: true, count: true });
        expect(result.keyCount).toEqual(1);
        expect(result.valueCount).toEqual(VALUES_PER_KEY);
        expect(result.values.length).toEqual(VALUES_PER_KEY);
        expect(result.entries[0].values.length).toEqual(VALUES_PER_KEY);
        expect(result.values.every(val => val.recordPointer[0] === 2)).toBeTrue();
    });

    it('loads ext_data values for range searches', async () => {
        const result = await tree.search('>=', 'k2', { entries: true, values: true, count: true });
        expect(result.keyCount).toEqual(4);
        expect(result.valueCount).toEqual(4 * VALUES_PER_KEY);
        expect(result.values.length).toEqual(4 * VALUES_PER_KEY);
        expect(result.entries.map(entry => entry.key)).toEqual(['k2', 'k3', 'k4', 'k5']);
    });

    it('counts values without entries', async () => {
        const result = await tree.search('!=', 'k1', { count: true });
        expect(result.keyCount).toEqual(4);
        expect(result.valueCount).toEqual(4 * VALUES_PER_KEY);
    });

    it('applies filter on ext_data values', async () => {
        // Use half of the values of k2 and k4 as filter
        const filterSource = await tree.search('in', ['k2', 'k4'], { entries: true });
        const filter = filterSource.entries.map(entry => {
            const copy = Object.create(Object.getPrototypeOf(entry)) as BinaryBPlusTreeLeafEntry;
            Object.assign(copy, entry);
            copy.values = entry.values.filter((_, i) => i % 2 === 0);
            return copy;
        });
        const result = await tree.search('exists', undefined, { entries: true, values: true, count: true, filter });
        expect(result.entries.map(entry => entry.key)).toEqual(['k2', 'k4']);
        expect(result.valueCount).toEqual(VALUES_PER_KEY); // 2 * (VALUES_PER_KEY / 2)
        expect(result.values.length).toEqual(VALUES_PER_KEY);
    });

    it('loads ext_data values for BlacklistingSearchOperator', async () => {
        // Blacklist the values of k1 and k5, using record pointers
        const blacklisted = [] as string[];
        const op = new BlacklistingSearchOperator(entry => {
            expect(entry.values.length).toEqual(VALUES_PER_KEY); // values must have been loaded
            if (entry.key === 'k1' || entry.key === 'k5') {
                blacklisted.push(entry.key);
                return entry.values;
            }
        });
        const result = await tree.search(op, undefined, { entries: true, values: true, count: true });
        expect(blacklisted).toEqual(['k1', 'k5']);
        expect(result.entries.map(entry => entry.key)).toEqual(['k2', 'k3', 'k4']);
        expect(result.valueCount).toEqual(3 * VALUES_PER_KEY);
        expect(result.values.length).toEqual(3 * VALUES_PER_KEY);
    });
});

describe('Binary B+Tree rebuild', () => {
    // Issue #231: removing many keys from an index could fail with "leaf is now empty and parent node has
    // only 1 entry, tree will have to be rebuilt", even after rebuilding. A rebuild filled all leafs except
    // the last one, which could end up with a single entry under a parent node with only 1 entry. Removing
    // that key needs a rebuild, which created the exact same tree again, so the removal kept failing.
    const debug = new DebugLogger('error', 'B+Tree');
    const recordPointer = (i: number) => [i & 255, (i >> 8) & 255, 0, 0];
    const keyFor = (i: number) => `k${i.toString().padStart(6, '0')}`;

    const load = (bytes: number[], id: string) => {
        const tree = new BinaryBPlusTree({ readFn: bytes, logger: debug });
        tree.id = id;
        tree.autoGrow = false;
        return tree;
    };
    const rebuild = async (tree: BinaryBPlusTree) => {
        const bytes = [] as number[];
        await tree.rebuild(BinaryWriter.forArray(bytes));
        return load(bytes, tree.id);
    };
    const createTree = async (n: number) => {
        // Non-unique, like data indexes
        const tree = new BPlusTree(255, false);
        for (let i = 0; i < n; i++) {
            tree.add(keyFor(i), recordPointer(i));
        }
        const bytes = [] as number[];
        await tree.toBinary(true, BinaryWriter.forArray(bytes));
        return rebuild(load(bytes, ID.generate()));
    };
    /** Removes a key the way DataIndex does: if it fails, rebuild the tree and try once more */
    const removeWithRetry = async (tree: BinaryBPlusTree, i: number) => {
        const op = () => tree.transaction([BinaryBPlusTree.TransactionOperation.remove(keyFor(i), recordPointer(i))]);
        try {
            await op();
        }
        catch (err) {
            tree = await rebuild(tree);
            await op();
        }
        return tree;
    };

    it('does not leave a last leaf that cannot be emptied', async () => {
        // With 255 max entries and a 95% fill factor, leafs get 242 entries. 243 entries used to
        // result in a last leaf with 1 entry, under a parent node with 1 entry.
        let tree = await createTree(243);
        tree = await removeWithRetry(tree, 242);
        expect(await tree.find(keyFor(242))).toBeNull();
        expect(await tree.find(keyFor(241))).not.toBeNull();
    });

    it('can remove all keys in descending order', async () => {
        const n = 1000;
        let tree = await createTree(n);
        for (let i = n - 1; i >= 0; i--) {
            tree = await removeWithRetry(tree, i);
        }
        const result = await tree.search('exists', undefined, { entries: true });
        expect(result.entries.length).toEqual(0);
    });
});
