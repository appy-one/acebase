/**
 * IPC settings to automatically spawn (or connect to) a local service/daemon process.
 * Use this to vertically scale database access: this allows multiple processes/threads on a single machine to access and modify the
 * database simultaneously.
 */
export interface IPCSocketSettings {
    /**
     * Use 'socket' IPC service/daemon with additional options
     */
    role: 'socket';

    /**
     * Max time in ms to keep started daemon running after the last client disconnects, defaults to 5000 (5s)
     */
    maxIdleTime?: number;

    /**
     * Path to code that returns an initialized logger plugin. Uses the built-in logger if not specified
     */
    loggerPluginPath?: string;

    /**
     * Path of the Unix socket (or named pipe on Windows) to use for the IPC service, instead of the default `[type].sock`
     * in the database directory. Use this if the default socket path is too long for a Unix socket (max 103 bytes on macOS,
     * 107 on Linux), or the database directory is on a file system that does not support Unix sockets.
     *
     * All processes that use the database must use the same socket path. Its directory must not be writable by other users
     * than the ones using the database (it can't be a shared directory like `/tmp`), otherwise they could create the socket
     * before the IPC service does, and intercept all IPC traffic. Use a private directory instead, eg in `$XDG_RUNTIME_DIR`.
     *
     * A database with transaction logging uses a separate IPC service for its transaction log: its socket path gets the
     * type inserted before the extension, eg `/run/myapp/db.sock` becomes `/run/myapp/db-transaction.sock`
     */
    socketPath?: string;
}
