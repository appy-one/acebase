import { createHash } from 'crypto';
import { accessSync, constants as fsConstants } from 'fs';
import { dirname, join } from 'path';

/**
 * Maximum byte length of a Unix socket path (sun_path is 108 bytes on Linux, 104 on macOS and BSDs, including a NULL terminator)
 */
const MAX_SOCKET_PATH_LENGTH = process.platform === 'linux' ? 107 : 103;

/**
 * Returns the socket path of a database's IPC service.
 *
 * On Unix systems, this is `[type].sock` in the database directory. Only users that have write access to the database
 * directory can connect to it, and other users cannot create the socket before the actual service does. Because there
 * is only 1 socket per database, there can only be 1 IPC service (the master), also if processes of multiple users
 * use the database, or open it through different paths (eg a symlink).
 *
 * On Windows, a named pipe is used. Named pipes are shared by all users, so the same applies.
 */
export function getSocketPath(filePath: string) {
    const match = filePath.match(/[\\\/]([^\\\/]+)\.acebase[\\\/]([^\\\/]+)\.([^.\\\/]+)$/);
    const dbName = match ? match[1] : 'db';
    const dbType = match ? match[2] : 'data';
    if (process.platform === 'win32') {
        // Create named pipe
        const shortHash = createHash('sha256').update(filePath).digest('hex').slice(0, 8);
        return `\\\\.\\pipe\\${dbName}-${dbType}-${shortHash}.acebase`;
    }
    return join(dirname(filePath), `${dbType}.sock`);
}

/**
 * Checks whether a socket path can be used, returns an error message if it is too long for a Unix socket
 */
export function getSocketPathError(socketPath: string) {
    if (process.platform === 'win32') { return null; }
    const length = Buffer.byteLength(socketPath);
    if (length <= MAX_SOCKET_PATH_LENGTH) { return null; }
    return `The IPC socket path "${socketPath}" is ${length} bytes long, the maximum for a Unix socket is ${MAX_SOCKET_PATH_LENGTH} bytes. `
        + `Move the database to a location with a shorter path, or open it through a shorter path in all processes, eg a symbolic link to the directory it is in`;
}

/**
 * Checks whether the current process can create files in a directory. If the directory does not exist yet, checks its
 * nearest existing parent directory, in which it would be created
 */
export function isWritableDir(dir: string) {
    for (let current = dir; ; current = dirname(current)) {
        try {
            accessSync(current, fsConstants.W_OK);
            return true;
        }
        catch (err) {
            if (err.code !== 'ENOENT' || dirname(current) === current) { return false; }
        }
    }
}

// export const MSG_DELIMITER = String.fromCharCode(0) + String.fromCharCode(1) + String.fromCharCode(3) + String.fromCharCode(5) + String.fromCharCode(0);
export const MSG_DELIMITER = '\n';
