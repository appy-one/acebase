import { existsSync } from 'fs';
import { chmod, mkdir, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { AceBase, ID } from '..';
import { TEMP_DB_PATH } from './tempdb';

const waitFor = async (check: () => boolean, timeout: number) => {
    const start = Date.now();
    while (!check() && Date.now() - start < timeout) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return check();
};

describe('Socket IPC service', () => {
    let dbname: string, dir: string;

    beforeEach(() => {
        if (process.platform === 'win32') {
            pending('Windows uses named pipes');
        }
        dbname = 'test-' + ID.generate();
        dir = join(TEMP_DB_PATH, `${dbname}.acebase`);
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('creates its socket in the database directory', async () => {
        const db = new AceBase(dbname, { storage: { path: TEMP_DB_PATH, ipc: 'socket' }, logLevel: 'error' });
        await db.ready();
        await db.ref('test').set({ text: 'written' }); // Makes sure the service is running
        expect(existsSync(join(dir, 'data.sock'))).toBeTrue();
        await db.close();

        // The service exits once its last client disconnected, and removes its socket
        expect(await waitFor(() => !existsSync(join(dir, 'data.sock')), 10000)).toBeTrue();
    }, 20000);

    it('refuses a database path that is too long for a socket', async () => {
        // Existing directory, so the socket path length is what gets checked
        const path = join(TEMP_DB_PATH, `${dbname}-${'x'.repeat(100)}`);
        await mkdir(path);
        try {
            expect(() => new AceBase(dbname, { storage: { path, ipc: 'socket' }, logLevel: 'error' }))
                .toThrowError(/is \d+ bytes long, the maximum for a Unix socket is \d+ bytes/);
            expect(existsSync(join(path, `${dbname}.acebase`))).toBeFalse();
        }
        finally {
            await rm(path, { recursive: true, force: true });
        }
    });

    it('refuses a database directory without write access', async () => {
        if (process.getuid() === 0) {
            pending('root has write access to any directory');
        }
        const db0 = new AceBase(dbname, { storage: { path: TEMP_DB_PATH, ipc: undefined }, logLevel: 'error' });
        await db0.ready();
        await db0.close();
        await chmod(dir, 0o555);
        try {
            expect(() => new AceBase(dbname, { storage: { path: TEMP_DB_PATH, ipc: 'socket' }, logLevel: 'error' }))
                .toThrowError(/no write access to the database directory/);
            expect(existsSync(join(dir, 'data.sock'))).toBeFalse();
        }
        finally {
            await chmod(dir, 0o755);
        }
    });

    it('uses a custom socket path, eg for a database path that is too long', async () => {
        // Database in a directory with a path that is too long for the default socket path
        const longPath = join(TEMP_DB_PATH, `${dbname}-${'x'.repeat(100)}`);
        const socketDir = await mkdtemp(join(TEMP_DB_PATH, 'acebase-test-'));
        await mkdir(longPath);
        try {
            const socketPath = join(socketDir, 'db.sock');
            const options = { storage: { path: longPath, ipc: { role: 'socket' as const, socketPath } }, transactions: { log: true }, logLevel: 'error' as const };
            const db = new AceBase(dbname, options);
            await db.ready();
            await db.ref('test').set({ text: 'written' });
            expect((await db.ref('test/text').get()).val()).toBe('written');

            // Transaction log storage uses its own socket
            expect(existsSync(socketPath)).toBeTrue();
            expect(existsSync(join(socketDir, 'db-transaction.sock'))).toBeTrue();
            expect(existsSync(join(longPath, `${dbname}.acebase`, 'data.sock'))).toBeFalse();
            await db.close();
            expect(await waitFor(() => !existsSync(socketPath), 10000)).toBeTrue();
        }
        finally {
            await rm(longPath, { recursive: true, force: true });
            await rm(socketDir, { recursive: true, force: true });
        }
    }, 20000);

    it('refuses a custom socket path in a directory that is writable by all users', () => {
        // /tmp is writable by all users (with sticky bit)
        expect(() => new AceBase(dbname, { storage: { path: TEMP_DB_PATH, ipc: { role: 'socket', socketPath: '/tmp/acebase-test.sock' } }, logLevel: 'error' }))
            .toThrowError(/writable by all users/);
    });
});
