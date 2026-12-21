import { spawn, ChildProcess } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { chmod, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { AceBase, ID } from '..';
import { acquireIPCLock, getIPCLockHolder, getIPCLockPath, releaseIPCLock } from '../ipc/service/shared';

/** Starts a process that keeps running until it is killed */
const startProcess = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);

/** Gets the pid of a process that has exited */
const getDeadPid = async () => {
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise(resolve => child.once('exit', resolve));
    return child.pid;
};

const waitFor = async (check: () => boolean, timeout: number) => {
    const start = Date.now();
    while (!check() && Date.now() - start < timeout) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return check();
};

describe('IPC lock', () => {
    let dir: string, lockPath: string, other: ChildProcess;

    beforeEach(async () => {
        dir = join(__dirname, `test-ipclock-${ID.generate()}.acebase`);
        await mkdir(dir);
        lockPath = getIPCLockPath(join(dir, 'data.db'));
    });

    afterEach(async () => {
        other?.kill();
        other = undefined;
        await rm(dir, { recursive: true, force: true });
    });

    it('is acquired if it is free, and released by its holder only', () => {
        expect(lockPath).toBe(join(dir, 'data.ipclock'));
        expect(acquireIPCLock(lockPath)).toBeTrue();
        expect(readFileSync(lockPath, 'utf8')).toBe(process.pid.toString());
        expect(getIPCLockHolder(lockPath)).toBe(process.pid);
        releaseIPCLock(lockPath);
        expect(existsSync(lockPath)).toBeFalse();
        expect(getIPCLockHolder(lockPath)).toBeNull();

        // Lock of another process must not be released
        writeFileSync(lockPath, '12345');
        releaseIPCLock(lockPath);
        expect(readFileSync(lockPath, 'utf8')).toBe('12345');
    });

    it('cannot be acquired while another running process holds it', () => {
        other = startProcess();
        writeFileSync(lockPath, other.pid.toString());
        expect(acquireIPCLock(lockPath)).toBeFalse();
        expect(readFileSync(lockPath, 'utf8')).toBe(other.pid.toString());
        expect(getIPCLockHolder(lockPath)).toBe(other.pid);
    });

    it('takes over a stale lock of a process that is not running anymore', async () => {
        writeFileSync(lockPath, (await getDeadPid()).toString());
        expect(getIPCLockHolder(lockPath)).toBeNull();
        expect(acquireIPCLock(lockPath)).toBeTrue();
        expect(readFileSync(lockPath, 'utf8')).toBe(process.pid.toString());
        releaseIPCLock(lockPath);
    });
});

describe('Socket IPC service', () => {
    let dbname: string, lockPath: string, other: ChildProcess;

    beforeEach(() => {
        dbname = 'test-ipclock-' + ID.generate();
        lockPath = join(__dirname, `${dbname}.acebase`, 'data.ipclock');
    });

    afterEach(async () => {
        other?.kill();
        other = undefined;
        await rm(join(__dirname, `${dbname}.acebase`), { recursive: true, force: true });
    });

    it('holds the IPC lock while it is running', async () => {
        const db = new AceBase(dbname, { storage: { path: __dirname, ipc: 'socket' }, logLevel: 'error' });
        await db.ready();
        await db.ref('test').set({ text: 'written' }); // Makes sure the service is running
        const holder = getIPCLockHolder(lockPath);
        expect(holder).not.toBeNull();
        expect(holder).not.toBe(process.pid);
        await db.close();

        // The service exits once its last client disconnected
        expect(await waitFor(() => !existsSync(lockPath), 10000)).toBeTrue();
    }, 20000);

    it('does not become a second master if another service holds the IPC lock', async () => {
        // Create the database without IPC
        const db0 = new AceBase(dbname, { storage: { path: __dirname, ipc: undefined }, logLevel: 'error' });
        await db0.ready();
        await db0.close();

        // Simulate a running service that cannot be reached, eg one of another user that uses its private socket directory
        other = startProcess();
        writeFileSync(lockPath, other.pid.toString());

        const db = new AceBase(dbname, { storage: { path: __dirname, ipc: 'socket' }, logLevel: 'error' });
        await db.ready();
        await expectAsync(db.ref('test').set({ text: 'not allowed' })).toBeRejectedWithError(/is in use by IPC service process/);
        expect(readFileSync(lockPath, 'utf8')).toBe(other.pid.toString());
        await db.close();
    }, 30000);

    it('does not start without write access to the database directory', async () => {
        if (process.platform === 'win32' || process.getuid() === 0) {
            pending('Requires a non-root user on a Unix system');
        }
        const dir = join(__dirname, `${dbname}.acebase`);
        const db0 = new AceBase(dbname, { storage: { path: __dirname, ipc: undefined }, logLevel: 'error' });
        await db0.ready();
        await db0.close();
        await chmod(dir, 0o555);
        try {
            const db = new AceBase(dbname, { storage: { path: __dirname, ipc: 'socket' }, logLevel: 'error' });
            await db.ready();
            await expectAsync(db.ref('test').set({ text: 'not allowed' })).toBeRejectedWithError(/no write access to the database directory/);
            expect(existsSync(lockPath)).toBeFalse();
            await db.close();
        }
        finally {
            await chmod(dir, 0o755);
        }
    }, 30000);
});
