import { createHash } from 'crypto';
import { accessSync, constants as fsConstants, statSync } from 'fs';
import { dirname, extname, join } from 'path';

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
 *
 * A custom socket path (`IPCSocketSettings.socketPath`) is used as is for the main database, other storage types (eg
 * `transaction`) get their type inserted before its extension.
 */
export function getSocketPath(filePath: string, customPath?: string) {
    const match = filePath.match(/[\\\/]([^\\\/]+)\.acebase[\\\/]([^\\\/]+)\.([^.\\\/]+)$/);
    const dbName = match ? match[1] : 'db';
    const dbType = match ? match[2] : 'data';
    if (customPath) {
        if (dbType === 'data') { return customPath; }
        const ext = extname(customPath);
        return `${customPath.slice(0, customPath.length - ext.length)}-${dbType}${ext}`;
    }
    if (process.platform === 'win32') {
        // Create named pipe
        const shortHash = createHash('sha256').update(filePath).digest('hex').slice(0, 8);
        return `\\\\.\\pipe\\${dbName}-${dbType}-${shortHash}.acebase`;
    }
    return join(dirname(filePath), `${dbType}.sock`);
}

/**
 * Checks whether a socket path can be used, returns an error message if it is too long for a Unix socket, or if it is a
 * custom socket path in a directory that is writable by others
 * @param isCustomPath whether the socket path was set with `IPCSocketSettings.socketPath`
 */
export function getSocketPathError(socketPath: string, isCustomPath = false) {
    if (process.platform === 'win32') { return null; }
    const length = Buffer.byteLength(socketPath);
    if (length > MAX_SOCKET_PATH_LENGTH) {
        return `The IPC socket path "${socketPath}" is ${length} bytes long, the maximum for a Unix socket is ${MAX_SOCKET_PATH_LENGTH} bytes. `
            + (isCustomPath
                ? `Use a shorter socketPath`
                : `Move the database to a location with a shorter path, open it through a shorter path in all processes (eg a symbolic link to the directory it is in), or use the ipc socketPath setting`);
    }
    if (isCustomPath) {
        // Other users must not be able to create the socket before the service does (the database directory itself is not
        // checked: users that can write to it can change the database anyway)
        let mode: number;
        try {
            mode = statSync(dirname(socketPath)).mode;
        }
        catch {
            return null; // Directory does not exist yet, the service will create it as a private directory
        }
        if ((mode & 0o002) !== 0) {
            return `The directory of IPC socket path "${socketPath}" is writable by all users, which would allow them to intercept IPC traffic. Use a socketPath in a directory that is only writable by users of the database`;
        }
    }
    return null;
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
