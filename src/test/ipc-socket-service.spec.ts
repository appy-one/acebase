import { existsSync } from 'fs';
import { join } from 'path';
import { AceBase, ID } from '..';
import { createTempDB } from './tempdb';

describe('Socket IPC service', () => {

    it('creates a new database with the settings of the client', async () => {
        const { db, removeDB } = await createTempDB({
            config(options) {
                options.storage.recordSize = 256;
                options.storage.pageSize = 2048;
                options.storage.maxInlineValueSize = 32;
            },
        });
        try {
            // The service (master) creates the database, the client reads the settings from the created file
            const settings = db.api.storage.settings as typeof db.api.storage.settings & { recordSize: number; pageSize: number };
            expect(settings.recordSize).toBe(256);
            expect(settings.pageSize).toBe(2048);
            expect(settings.maxInlineValueSize).toBe(32);
        }
        finally {
            await removeDB();
        }
    });

    it('does not create a database for a readonly client', async () => {
        const dbname = 'test-' + ID.generate();
        expect(() => new AceBase(dbname, { logLevel: 'error', storage: { path: __dirname, ipc: 'socket', readOnly: true } }))
            .toThrowError(/Cannot create readonly database/);

        // Give an IPC service (if it was started) time to create the database
        await new Promise(resolve => setTimeout(resolve, 2000));
        expect(existsSync(join(__dirname, `${dbname}.acebase`))).toBeFalse();
    });

    it('does not create a database if the storage path does not exist', async () => {
        const dbname = 'test-' + ID.generate();
        const path = join(__dirname, 'non-existing-' + ID.generate());
        expect(() => new AceBase(dbname, { logLevel: 'error', storage: { path, ipc: 'socket' } }))
            .toThrowError(/storage path .* does not exist/);

        // Give an IPC service (if it was started) time to try creating the database
        await new Promise(resolve => setTimeout(resolve, 2000));
        expect(existsSync(path)).toBeFalse();
    });
});
