import { existsSync } from 'fs';
import { chmod, rm } from 'fs/promises';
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

    it('refuses a database path that is too long for a socket', () => {
        const path = join(TEMP_DB_PATH, 'x'.repeat(100));
        expect(() => new AceBase(dbname, { storage: { path, ipc: 'socket' }, logLevel: 'error' }))
            .toThrowError(/is \d+ bytes long, the maximum for a Unix socket is \d+ bytes/);
        expect(existsSync(path)).toBeFalse();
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
});
