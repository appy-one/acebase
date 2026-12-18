import { createServer, connect, Socket } from 'net';
import { unlink } from 'fs';
import { DebugLogger, LoggerPlugin } from 'acebase-core';
import { getSocketPath } from './shared';
import { AceBase, type AceBaseLocalSettings } from '../../index';

const ERROR = Object.freeze({
    ALREADY_RUNNING: { code: 'already_running', exitCode: 2 },
    UNKNOWN: { code: 'unknown', exitCode: 3 },
    NO_DB: { code: 'no_db', exitCode: 4 },
});

export async function startServer(
    dbFile: string,
    options: {
        /** path to code that returns an initialized logger plugin */
        loggerPluginPath?: string,
        logLevel: AceBaseLocalSettings['logLevel'],
        maxIdleTime: number,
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

    const socketPath = getSocketPath(dbFile);
    logger.info(`[starting socket server on path ${socketPath}]`);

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

    // Before listening, check whether a server is already running or a stale socket file exists.
    // This is the common case on macOS: socket files persist after process exit.
    const testClient = connect({ path: socketPath });
    testClient.once('connect', () => {
        testClient.destroy();
        logger.info(`socket server already running`);
        options.exit(ERROR.ALREADY_RUNNING.exitCode);
    });
    testClient.once('error', () => {
        // Nothing is listening (file absent, stale, or ECONNREFUSED) — remove any leftover and bind
        unlink(socketPath, (unlinkErr) => {
            if (unlinkErr && (unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.error(`Failed to remove stale socket: ${unlinkErr.message}`);
                options.exit(ERROR.UNKNOWN.exitCode);
                return;
            }
            server.listen({ path: socketPath, readableAll: true, writableAll: true });
        });
    });
}
