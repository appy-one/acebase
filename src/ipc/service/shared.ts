import { createHash } from 'crypto';
import { lstatSync, mkdirSync } from 'fs';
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

// export const MSG_DELIMITER = String.fromCharCode(0) + String.fromCharCode(1) + String.fromCharCode(3) + String.fromCharCode(5) + String.fromCharCode(0);
export const MSG_DELIMITER = '\n';
