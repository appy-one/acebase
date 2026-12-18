import { AceBase, ID, SQLiteStorageSettings } from '..';
import { rm } from 'fs/promises';

describe('SQLite storage', () => {
    let db: AceBase;
    let dbname: string;

    // Values longer than maxInlineValueSize, so they are stored in dedicated records
    const long = (str: string) => str.padEnd(100, '.');

    beforeAll(async () => {
        dbname = 'test-sqlite-' + ID.generate();
        db = new AceBase(dbname, { storage: new SQLiteStorageSettings({ path: __dirname }), logLevel: 'error' });
        await db.ready();
    });

    afterAll(async () => {
        await db.close();
        await rm(`${__dirname}/${dbname}.acebase`, { recursive: true, force: true });
    });

    it('treats single quotes in keys as data, not SQL', async () => {
        const evilKey = `x' OR '1'='1`;
        await db.ref('quotes').set({
            [evilKey]: { text: long('evil') },
            normal: { text: long('normal') },
        });
        await db.ref('quotes-sibling').set({ text: long('sibling') });

        // Read
        let snap = await db.ref('quotes').child(evilKey).get();
        expect(snap.val()).toEqual({ text: long('evil') });

        // Read with filter (uses IN clause)
        snap = await db.ref('quotes').get({ include: [evilKey] });
        expect(snap.val()).toEqual({ [evilKey]: { text: long('evil') } });

        // Read a non-existing child (uses parent lookup)
        snap = await db.ref('quotes').child(evilKey).child('missing').get();
        expect(snap.exists()).toBeFalse();

        // Reflect children
        const info = await db.ref('quotes').reflect('children', { limit: 10, skip: 0 });
        expect(info.list.map(c => c.key).sort()).toEqual([evilKey, 'normal'].sort());

        // Delete
        await db.ref('quotes').child(evilKey).remove();
        snap = await db.ref('quotes').get();
        expect(snap.val()).toEqual({ normal: { text: long('normal') } });
        snap = await db.ref('quotes-sibling').get();
        expect(snap.val()).toEqual({ text: long('sibling') });
    });

    it('treats LIKE wildcards in keys literally', async () => {
        await db.ref('wildcards').set({
            'a_b': { text: long('a_b') },
            'acb': { text: long('acb') },
            'a%': { text: long('a%') },
            'ab': { text: long('ab') },
        });

        // Reading a_b must not return acb's data, a% not ab's
        let snap = await db.ref('wildcards/a_b').get();
        expect(snap.val()).toEqual({ text: long('a_b') });
        snap = await db.ref('wildcards/a%').get();
        expect(snap.val()).toEqual({ text: long('a%') });

        // Removing a_b and a% must not remove acb and ab
        await db.ref('wildcards/a_b').remove();
        await db.ref('wildcards/a%').remove();
        snap = await db.ref('wildcards').get();
        expect(snap.val()).toEqual({
            'acb': { text: long('acb') },
            'ab': { text: long('ab') },
        });

        // Overwriting a node with a wildcard key must only replace its own children
        await db.ref('wildcards').update({ 'a_c': { x: long('x'), y: long('y') }, 'abc': { z: long('z') } });
        await db.ref('wildcards/a_c').set({ y: long('y2') });
        snap = await db.ref('wildcards/abc').get();
        expect(snap.val()).toEqual({ z: long('z') });
        snap = await db.ref('wildcards/a_c').get();
        expect(snap.val()).toEqual({ y: long('y2') });
    });
});
