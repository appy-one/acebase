import { createServer, connect, Socket } from 'net';
import { unlink, mkdirSync, statSync } from 'fs';
import { dirname } from 'path';
import { DebugLogger, LoggerPlugin } from 'acebase-core';
import { getSocketPath, getSocketPathError, isWritableDir } from './shared';
import { AceBase, type AceBaseLocalSettings } from '../../index';

const ERROR = Object.freeze({
    ALREADY_RUNNING: { code: 'already_running', exitCode: 2 },
    UNKNOWN: { code: 'unknown', exitCode: 3 },
    NO_DB: { code: 'no_db', exitCode: 4 },
    NO_ACCESS: { code: 'no_access', exitCode: 5 },
    UNSUPPORTED: { code: 'unsupported', exitCode: 6 },
});

/**
 * Errors when binding a socket that can mean we have no write access to its directory (or file system)
 */
const ACCESS_ERRORS = ['EPERM', 'EACCES', 'EROFS'];

/**
 * Errors when binding a socket that indicate the file system does not support Unix sockets. Some file systems use EPERM
 * for that, it is only treated as such if the directory is writable: otherwise it means we are not allowed to create files there
 */
const UNSUPPORTED_SOCKET_ERRORS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'];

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
        /** custom socket path to use instead of the default, see `IPCSocketSettings.socketPath` */
        socketPath?: string,
        /** settings to use if the service creates the database. Existing databases use the settings stored in the file */
        createSettings?: { recordSize?: number, pageSize?: number, maxInlineValueSize?: number },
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

    const socketPath = getSocketPath(dbFile, options.socketPath);
    const socketPathError = getSocketPathError(socketPath, !!options.socketPath);
    if (socketPathError) {
        logger.error(socketPathError);
        return options.exit(ERROR.UNSUPPORTED.exitCode);
    }

    const server = createServer();

    server.on('listening', () => {
        // Started successful
        process.on('SIGINT', () => server.close());
        process.on('exit', (code) => {
            logger.info(`exiting with code ${code}`);
        });

        // Start the "master" IPC client
        db = new AceBase(dbName, { logLevel: options.logLevel, logger, storage: { ...options.createSettings, type: storageType, path: storagePath, ipc: server } });
    });

    server.on('error', (err: Error & { code: string }) => {
        if (process.platform !== 'win32' && ACCESS_ERRORS.includes(err.code) && !isWritableDir(dirname(socketPath))) {
            // Without write access to the database directory, this process cannot be the master of the database: it
            // must be able to write the database file and create index files
            logger.error(`cannot create socket ${socketPath} (${err.code}): no write access to the database directory`);
            return options.exit(ERROR.NO_ACCESS.exitCode);
        }
        if (process.platform !== 'win32' && UNSUPPORTED_SOCKET_ERRORS.includes(err.code)) {
            logger.error(`cannot create socket ${socketPath} (${err.code}): the file system of the database directory does not support Unix sockets`);
            return options.exit(ERROR.UNSUPPORTED.exitCode);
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
        db?.close();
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

    // Before listening, check whether a server is already running, or a stale socket file exists.
    // This is the common case on macOS: socket files persist after process exit.
    if (await isListening(socketPath)) {
        logger.info(`socket server already running`);
        return options.exit(ERROR.ALREADY_RUNNING.exitCode);
    }

    // Nothing is listening (file absent, stale, or ECONNREFUSED) — remove any leftover and bind
    logger.info(`[starting socket server on path ${socketPath}]`);
    let socketMode: number;
    if (process.platform !== 'win32') {
        try {
            // Allow the same users to connect that are allowed to write to the socket's directory (the database directory,
            // unless a custom socket path is used). Create a missing custom socket directory as private directory
            mkdirSync(dirname(socketPath), { recursive: true, ...(options.socketPath && { mode: 0o700 }) });
            const dirWriteBits = statSync(dirname(socketPath)).mode & 0o222;
            socketMode = dirWriteBits | (dirWriteBits << 1); // rw for owner, group and/or others
        }
        catch (err) {
            logger.error(`Failed to prepare socket directory: ${err.message}`);
            return options.exit(ERROR.UNKNOWN.exitCode);
        }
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
}
