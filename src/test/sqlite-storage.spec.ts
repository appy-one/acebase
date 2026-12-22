import { AceBase, ID, SQLiteStorageSettings } from '..';
import { rm } from 'fs/promises';

// sqlite3 is not a dependency of acebase. Install it to run these tests: npm i --no-save sqlite3
let hasSQLite = true;
try {
    require.resolve('sqlite3');
}
catch {
    hasSQLite = false;
}

describe('SQLite storage', () => {
    let db: AceBase;
    let dbname: string;

    beforeEach(async () => {
        if (!hasSQLite) {
            pending('sqlite3 is not installed');
        }
        dbname = 'test-sqlite-' + ID.generate();
        db = new AceBase(dbname, { logLevel: 'error', storage: new SQLiteStorageSettings({ path: __dirname }) });
        await db.ready();
    });

    afterEach(async () => {
        if (!db) { return; }
        await db.close();
        await rm(`${__dirname}/${dbname}.acebase`, { recursive: true, force: true });
        db = null;
    });

    const long = 'x'.repeat(100); // too long to be stored inline

    it('removes old inline properties when overwriting an object', async () => {
        await db.ref('user').set({ name: 'Ewout', bio: long });
        await db.ref('user').set({ bio: long + 'y' });
        expect((await db.ref('user').get()).val()).toEqual({ bio: long + 'y' });

        await db.ref('user').set({ age: 3 });
        expect((await db.ref('user').get()).val()).toEqual({ age: 3 });

        await db.ref('ab').set({ b: long, cd: { b: long, cd: 3 } });
        await db.ref('ab/cd').set({ b: 4 });
        expect((await db.ref('ab').get()).val()).toEqual({ b: long, cd: { b: 4 } });
    });

    it('overwrites an object with a string', async () => {
        await db.ref('user').set({ name: 'Ewout', bio: long, address: { city: 'Amsterdam' } });
        await db.ref('user').set(long);
        expect((await db.ref('user').get()).val()).toEqual(long);

        await db.ref('user').set({ name: 'Ewout' });
        expect((await db.ref('user').get()).val()).toEqual({ name: 'Ewout' });
    });
});
