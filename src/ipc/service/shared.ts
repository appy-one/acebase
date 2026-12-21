import { createHash } from 'crypto';
import { accessSync, constants as fsConstants, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

/**
 * Maximum byte length of a Unix socket path (sun_path is 108 bytes on Linux, 104 on macOS and BSDs, including a NULL terminator)
 */
const MAX_SOCKET_PATH_LENGTH = process.platform === 'linux' ? 107 : 103;

/**
 * Returns the socket paths a database's IPC service can listen on, in order of preference. Peers must try connecting to
 * them in the same order.
 *
 * 1. `[type].sock` in the database directory: only users that have access to the database directory can connect to it,
 *    and other users cannot create the socket before the actual service does. This allows processes of multiple users that
 *    have write access to the same database to share a single IPC service.
 * 2. A private (0700) directory owned by the current user. Used if the path in the database directory exceeds the
 *    maximum socket path length, or if the database's file system does not support Unix sockets. Processes of
 *    different users cannot share an IPC service in that case.
 *
 * On Windows, a named pipe is used.
 */
export function getSocketPaths(filePath: string) {
    const match = filePath.match(/[\\\/]([^\\\/]+)\.acebase[\\\/]([^\\\/]+)\.([^.\\\/]+)$/);
    const dbName = match ? match[1] : 'db';
    const dbType = match ? match[2] : 'data';
    if (process.platform === 'win32') {
        // Create named pipe
        const shortHash = createHash('sha256').update(filePath).digest('hex').slice(0, 8);
        return [`\\\\.\\pipe\\${dbName}-${dbType}-${shortHash}.acebase`];
    }
    const paths = [] as string[];
    const dbDirPath = join(dirname(filePath), `${dbType}.sock`);
    if (Buffer.byteLength(dbDirPath) <= MAX_SOCKET_PATH_LENGTH) {
        paths.push(dbDirPath);
    }
    const hash = createHash('sha256').update(filePath).digest('hex').slice(0, 16);
    paths.push(join(getPrivateSocketDir(), `${dbType}-${hash}.sock`));
    return paths;
}

/**
 * Gets the path of the private directory for IPC sockets of the current user. Uses `$XDG_RUNTIME_DIR` if available,
 * the OS temp directory otherwise.
 */
export function getPrivateSocketDir() {
    const baseDir = process.env.XDG_RUNTIME_DIR || tmpdir();
    return join(baseDir, `acebase-${process.getuid()}`);
}

/**
 * Checks whether a directory is owned by the current user and not accessible by others, so no other user can have
 * created a socket in it. Throws if the directory exists but is not private, returns false if it does not exist.
 */
export function isPrivateDir(dir: string) {
    let stats;
    try {
        stats = lstatSync(dir);
    }
    catch (err) {
        if (err.code === 'ENOENT') { return false; }
        throw err;
    }
    if (!stats.isDirectory() || stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0) {
        throw new Error(`IPC socket directory "${dir}" is not a private directory owned by the current user`);
    }
    return true;
}

/**
 * Checks whether a socket path returned by `getSocketPaths` can be trusted. A path in the private socket directory is only
 * trusted if that directory is owned by the current user and not accessible by others, so a socket in it cannot have been
 * created by another user.
 */
export function isTrustedSocketPath(path: string) {
    if (process.platform === 'win32' || dirname(path) !== getPrivateSocketDir()) {
        return true;
    }
    try {
        return isPrivateDir(dirname(path));
    }
    catch {
        return false;
    }
}

/**
 * Creates the private socket directory if it does not exist yet, and checks it is private
 */
export function ensurePrivateDir(dir: string) {
    try {
        mkdirSync(dir, { mode: 0o700 });
    }
    catch (err) {
        if (err.code !== 'EEXIST') { throw err; }
    }
    if (!isPrivateDir(dir)) {
        throw new Error(`Failed to create IPC socket directory "${dir}"`);
    }
}

/**
 * Checks whether the current process can create files in a directory
 */
export function isWritableDir(dir: string) {
    try {
        accessSync(dir, fsConstants.W_OK);
        return true;
    }
    catch {
        return false;
    }
}

/**
 * Returns the path of the lock file the IPC service holds while it is the master of a database: `[type].ipclock` in the
 * database directory. The lock makes sure there is only 1 master per database, even if processes cannot reach each
 * other's IPC service. That can happen when processes of different users cannot share a socket in the database directory,
 * or when the database is opened through different paths (eg a symlink). Not used on Windows, where the single named pipe
 * of a database (shared by all users) makes sure of that.
 */
export function getIPCLockPath(dbFile: string) {
    return dbFile.replace(/\.db$/, '') + '.ipclock';
}

/**
 * Checks whether a process is running. Also works for processes of other users: signal 0 is not delivered, but
 * fails with EPERM instead of ESRCH if the process exists and we are not allowed to signal it.
 */
function isProcessAlive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === 'EPERM';
    }
}

/**
 * Reads the content of a lock file, returns null if it does not exist
 */
function readLock(path: string) {
    try {
        return readFileSync(path, 'utf8');
    }
    catch (err) {
        if (err.code === 'ENOENT') { return null; }
        throw err;
    }
}

/**
 * Returns the pid of the running process that holds the IPC lock, or null if the lock is not held (or stale)
 */
export function getIPCLockHolder(lockPath: string) {
    const pid = parseInt(readLock(lockPath));
    return pid > 0 && isProcessAlive(pid) ? pid : null;
}

/**
 * Tries to acquire the IPC lock for the current process. Takes over the lock if the process that held it is not running
 * anymore. Returns false if another running process holds the lock.
 */
export function acquireIPCLock(lockPath: string) {
    // Write our pid to a temporary file first, then hard link it to the lock path. Linking fails if the lock exists, and
    // other processes will never see an empty lock file while it is being written
    const content = process.pid.toString();
    const tempPath = `${lockPath}.${process.pid}.tmp`;
    writeFileSync(tempPath, content);
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                linkSync(tempPath, lockPath);
                return true;
            }
            catch (err) {
                if (err.code !== 'EEXIST') { throw err; }
            }
            const current = readLock(lockPath);
            if (current === null) {
                continue; // Lock was released in the meantime, try again
            }
            const pid = parseInt(current);
            if (pid > 0 && isProcessAlive(pid)) {
                return false;
            }

            // Stale lock of a process that is not running anymore. Move it out of the way, and check whether it was
            // still the same stale lock: another process might have taken it over in the meantime
            const stalePath = `${lockPath}.${process.pid}.stale`;
            try {
                renameSync(lockPath, stalePath);
            }
            catch (err) {
                if (err.code === 'ENOENT') { continue; } // Removed by another process
                throw err;
            }
            const moved = readLock(stalePath);
            if (moved === current) {
                unlinkSync(stalePath);
                continue; // Try again
            }
            // We moved the new lock of another process that took over the stale lock. Put it back (fails if yet another
            // process created a lock in the meantime) and let that process be the master
            try {
                linkSync(stalePath, lockPath);
            }
            catch {
                // Ignore
            }
            unlinkSync(stalePath);
            return false;
        }
        return false;
    }
    finally {
        try {
            unlinkSync(tempPath);
        }
        catch {
            // Ignore
        }
    }
}

/**
 * Releases the IPC lock, if it is held by the current process
 */
export function releaseIPCLock(lockPath: string) {
    try {
        if (readLock(lockPath) === process.pid.toString()) {
            unlinkSync(lockPath);
        }
    }
    catch {
        // Ignore
    }
}

// export const MSG_DELIMITER = String.fromCharCode(0) + String.fromCharCode(1) + String.fromCharCode(3) + String.fromCharCode(5) + String.fromCharCode(0);
export const MSG_DELIMITER = '\n';
