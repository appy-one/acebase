import { createServer, connect, Socket } from 'net';
import { unlink, mkdirSync, statSync } from 'fs';
import { dirname } from 'path';
import { DebugLogger, LoggerPlugin } from 'acebase-core';
import { getSocketPaths, getPrivateSocketDir, ensurePrivateDir, isTrustedSocketPath, getIPCLockPath, acquireIPCLock, releaseIPCLock, getIPCLockHolder, isWritableDir } from './shared';
import { AceBase, type AceBaseLocalSettings } from '../../index';

const ERROR = Object.freeze({
    ALREADY_RUNNING: { code: 'already_running', exitCode: 2 },
    UNKNOWN: { code: 'unknown', exitCode: 3 },
    NO_DB: { code: 'no_db', exitCode: 4 },
    LOCKED: { code: 'locked', exitCode: 5 },
    NO_ACCESS: { code: 'no_access', exitCode: 6 },
});

/**
 * Errors when binding a socket in the database directory that indicate its file system does not support Unix sockets.
 * The service will fall back to the next socket path in that case. Some file systems use EPERM for that, it is only
 * treated as such if the directory is writable: otherwise it means we are not allowed to create files there.
 */
const UNSUPPORTED_SOCKET_ERRORS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'];

/**
 * Errors when binding a socket that can mean we have no write access to its directory (or file system)
 */
const ACCESS_ERRORS = ['EPERM', 'EACCES', 'EROFS'];

/**
 * Tests whether a service is listening on given socket path
 */
function isListening(path: string) {
    return new Promise<boolean>(resolve => {
        const client = connect({ path });
        client.once('connect', () => {
            client.destroy();
            resolve(true);
        });
        client.once('error', () => resolve(false));
    });
}

export async function startServer(
    dbFile: string,
    options: {
        /** path to code that returns an initialized logger plugin */
        loggerPluginPath?: string,
        logLevel: AceBaseLocalSettings['logLevel'],
        maxIdleTime: number,
        exit: (code: number) => void
    }
) {
    const fileMatch = dbFile.match(/^(?<storagePath>.*([\\\/]))(?<dbName>.+)\.acebase\2(?<storageType>[a-z]+)\.db$/);
    if (!fileMatch) {
        return options.exit(ERROR.NO_DB.exitCode);
    }
    const { storagePath, dbName, storageType } = fileMatch.groups;
    const logger = options.loggerPluginPath
        ? await (async () => {
            const logger = await import(options.loggerPluginPath);
            return (logger.default ?? logger) as LoggerPlugin;
        })()
        : new DebugLogger(options.logLevel, `[IPC service ${dbName}:${storageType}]`);
    let db: AceBase; // Will be opened when listening

    const sockets = [] as Socket[];

    const socketPaths = getSocketPaths(dbFile);
    let socketPath: string; // The path we are listening on, set by listen()

    const server = createServer();

    // Lock file that makes sure we are the only master of the database. Other processes might not be able to reach this
    // service, eg if they run as another user and their socket is in a private directory, and would start their own.
    // Not needed on Windows: there is only 1 named pipe per database, shared by all users, so that is the lock
    const useLock = process.platform !== 'win32';
    const lockPath = getIPCLockPath(dbFile);
    let lockAcquired = false;

    /**
     * Acquires the lock before the database is opened. Closes the server and returns false if that is not possible
     */
    const lock = () => {
        if (!useLock) { return true; }
        try {
            mkdirSync(dirname(lockPath), { recursive: true });
            lockAcquired = acquireIPCLock(lockPath);
        }
        catch (err) {
            logger.error(`Failed to acquire IPC lock ${lockPath}: ${err.message}`);
            server.close(() => options.exit(ERROR.UNKNOWN.exitCode));
            return false;
        }
        if (!lockAcquired) {
            logger.error(`database is in use by IPC service process ${getIPCLockHolder(lockPath) ?? '(unknown)'}, which is not listening on socket ${socketPath}. Processes of different users must be able to use the socket in the database directory to share a database`);
            server.close(() => options.exit(ERROR.LOCKED.exitCode));
            return false;
        }
        process.on('exit', () => releaseIPCLock(lockPath));
        return true;
    };

    server.on('listening', () => {
        if (!lock()) { return; }

        // Started successful
        process.on('SIGINT', () => server.close());
        process.on('exit', (code) => {
            logger.info(`exiting with code ${code}`);
        });

        // Start the "master" IPC client
        db = new AceBase(dbName, { logLevel: options.logLevel, logger, storage: { type: storageType, path: storagePath, ipc: server } });
    });

    server.on('error', (err: Error & { code: string }) => {
        const nextIndex = socketPaths.indexOf(socketPath) + 1;
        if (ACCESS_ERRORS.includes(err.code) && !isWritableDir(dirname(socketPath))) {
            // Without write access to the database directory, this process cannot be the master of the database: it
            // must be able to write the database file and create index files. Don't fall back to another socket path
            logger.error(`cannot create socket ${socketPath} (${err.code}): no write access to the database directory`);
            return options.exit(ERROR.NO_ACCESS.exitCode);
        }
        if (UNSUPPORTED_SOCKET_ERRORS.includes(err.code) && nextIndex < socketPaths.length) {
            logger.warn(`cannot create socket ${socketPath} (${err.code}), using ${socketPaths[nextIndex]} instead. Processes of other users cannot connect to this IPC service`);
            return listen(nextIndex);
        }
        if (err.code === 'EADDRINUSE') {
            // Race condition: another process grabbed the socket between our pre-check and listen call.
            // Test-connect to confirm it's truly already running.
            const testClient = connect({ path: socketPath });
            testClient.once('connect', () => {
                testClient.destroy();
                logger.info(`socket server already running`);
                options.exit(ERROR.ALREADY_RUNNING.exitCode);
            });
            testClient.once('error', () => {
                logger.error(`socket server error: EADDRINUSE but nothing is listening`);
                options.exit(ERROR.UNKNOWN.exitCode);
            });
            return;
        }
        logger.error(`socket server error ${err.code ?? err.message}`);
        options.exit(ERROR.UNKNOWN.exitCode);
    });

    let connectionsMade = false;
    server.on('connection', (socket) => {
        // New socket connected handler
        connectionsMade = true;
        sockets.push(socket);
        logger.info(`socket connected, total: ${sockets.length}`);

        socket.on('close', (hadError) => {
            // Socket is closed
            sockets.splice(sockets.indexOf(socket), 1);
            logger.info(`socket disconnected${hadError ? ' because of an error' : ''}, total: ${sockets.length}`);
            if (sockets.length === 0) {
                const stop = () => {
                    logger.info(`closing server socket because there are no more connected clients, exiting with code 0`);
                    // Stop socket server
                    server.close((err) => {
                        options.exit(err ? ERROR.UNKNOWN.exitCode : 0);
                    });
                };
                if (options.maxIdleTime > 0) {
                    setTimeout(() => {
                        if (sockets.length === 0) { stop(); }
                    }, 5000);
                }
                else {
                    stop();
                }
            }
        });
    });

    server.on('close', () => {
        // Clean up socket file so subsequent runs don't hit EADDRINUSE
        unlink(socketPath, () => { /* ignore errors on close cleanup */ });
        // Release the lock once the database is closed. If the process exits before that, the exit handler releases it
        Promise.resolve(db?.close()).catch(() => { /* ignore */ }).finally(() => lockAcquired && releaseIPCLock(lockPath));
    });

    // Exit if no clients connect at all. With maxIdleTime 0 (exit as soon as the last client disconnects), a grace period
    // is used so the service does not keep running forever if the client that started it connected to another service
    // that was shutting down at that time
    const startupIdleTime = options.maxIdleTime > 0 ? options.maxIdleTime : 10000;
    setTimeout(() => {
        if (!connectionsMade) {
            logger.info(`closing server socket because no clients connected, exiting with code 0`);
            // Stop socket server
            server.close((err) => {
                options.exit(err ? ERROR.UNKNOWN.exitCode : 0);
            });
        }
    }, startupIdleTime).unref();

    /**
     * Starts listening on the socket path at given index, removes a stale socket file first
     */
    const listen = (index: number) => {
        socketPath = socketPaths[index];
        logger.info(`[starting socket server on path ${socketPath}]`);
        const isWindows = process.platform === 'win32';
        let socketMode: number;
        try {
            if (!isWindows && dirname(socketPath) === getPrivateSocketDir()) {
                ensurePrivateDir(dirname(socketPath));
            }
            else if (!isWindows) {
                // Socket in database directory. Allow the same users to connect that are allowed to write to the directory
                mkdirSync(dirname(socketPath), { recursive: true });
                const dirWriteBits = statSync(dirname(socketPath)).mode & 0o222;
                socketMode = dirWriteBits | (dirWriteBits << 1); // rw for owner, group and/or others
            }
        }
        catch (err) {
            logger.error(`Failed to prepare socket directory: ${err.message}`);
            return options.exit(ERROR.UNKNOWN.exitCode);
        }
        unlink(socketPath, (unlinkErr) => {
            if (unlinkErr && (unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.error(`Failed to remove stale socket: ${unlinkErr.message}`);
                options.exit(ERROR.UNKNOWN.exitCode);
                return;
            }
            if (typeof socketMode === 'number') {
                // Use umask to create the socket with the right permissions, chmod after creation would allow connections in between
                const umask = process.umask(0o777 & ~socketMode);
                try {
                    server.listen({ path: socketPath });
                }
                finally {
                    process.umask(umask);
                }
            }
            else {
                server.listen({ path: socketPath });
            }
        });
    };

    // Before listening, check whether a server is already running on any of the socket paths, or a stale socket file exists.
    // This is the common case on macOS: socket files persist after process exit.
    for (const path of socketPaths) {
        if (isTrustedSocketPath(path) && await isListening(path)) {
            logger.info(`socket server already running`);
            return options.exit(ERROR.ALREADY_RUNNING.exitCode);
        }
    }
    // Nothing is listening (file absent, stale, or ECONNREFUSED) — remove any leftover and bind
    listen(0);
}
