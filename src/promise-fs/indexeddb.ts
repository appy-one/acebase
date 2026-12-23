import { ID, SimpleCache, SimpleEventEmitter } from 'acebase-core';
import { flags } from './flags.js';
import { ThreadSafe2, ThreadSafeLock2 } from '../thread-safe.js';

export type TypedArray = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | BigUint64Array | BigInt64Array;

/*
    Browser implementation of pfs, storing files in IndexedDB.

    Storage layout:
    - Directory database "acebase-fs": object store "files" maps file paths to file ids, object store "orphans"
      contains ids of files that were removed or replaced (by rename). Like inodes on a real file system, open
      files keep working after they were removed or replaced. Their storage is deleted once no context has
      them open anymore. AceBase relies on this: an index rebuild replaces the index file while other tabs
      may still be reading the old one, until they are notified to reopen it.
    - Each file is stored in its own database "acebase-fs:<id>", with object stores "stat" (file stats) and
      "data" (blocks of BLOCK_SIZE bytes).

    Multiple browsing contexts (tabs, workers) can open the same file. Access is coordinated per file with
    the Web Locks API:
    - The first context that opens a file gets an exclusive lock, and uses a block cache and delayed commits.
    - If another context opens the file, it asks the lock holder (through a BroadcastChannel) to share the file.
      The holder commits pending writes, drops its cache and switches to shared mode. All contexts then read and
      write directly from and to IndexedDB, each read, write or truncate in a single transaction, so changes
      are immediately visible to everyone and concurrent read-modify-writes of the same block are atomic.
    - Without Web Locks API or BroadcastChannel support, files are always opened in shared mode.
*/

const DEBUG_MODE = false;
const MAX_UNCOMMITTED_BLOCKS = 64; // max number of uncommitted block writes before forcing immediate commit (64 = 512KB with 8192b sized blocks)
const COMMIT_TIMEOUT = 500; // ms after last write
const BLOCK_SIZE = 8192;
const MAX_CACHE_ENTRIES = 1000;  // 8MB cache with blocksize 8192
const SHARE_WAIT_WARNING = 5000; // ms to wait for a file to be shared by another context before logging a warning
const DIRECTORY_DB_NAME = 'acebase-fs';
const FILE_DB_PREFIX = 'acebase-fs:';
const LOCK_PREFIX = 'acebase-fs:';
const CHANNEL_NAME = 'acebase-fs';

// Minimal polyfill for Node.js Buffer, only installed if no (polyfilled) Buffer is available.
// Uses globalThis so it also works in Web Workers, where window is not defined.
class BrowserBuffer {
    constructor() { throw new Error('Don\'t use Buffer constructor, use Buffer.alloc or Buffer.from'); }
    static from(source: ArrayBufferLike | ArrayLike<number>, byteOffset?: number, length?: number) {
        if (source instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer)) {
            return new Uint8Array(source, byteOffset, length);
        }
        return new Uint8Array(source as ArrayLike<number>);
    }
    static alloc(byteLength: number) {
        return new Uint8Array(byteLength);
    }
    static [Symbol.hasInstance](obj: any) {
        // Node.js Buffers are Uint8Arrays, so treat any Uint8Array as a Buffer
        return obj instanceof Uint8Array;
    }
}
if (typeof (globalThis as any).Buffer === 'undefined') {
    (globalThis as any).Buffer = BrowserBuffer;
}

export abstract class pfs {
    /** The file system is stored in IndexedDB */
    static get hasFileSystem() { return typeof indexedDB !== 'undefined'; }
    static get fs(): null { return null; }
    static get flags() {
        return flags;
    }

    static async exists(path: string): Promise<boolean> {
        return exists(path);
    }

    /**
     * Opens a file for reading, writing or both
     * @param path
     * @param flags see pfs.flags, default is pfs.flags.read ('r')
     * @param mode not used
     * @returns returns a promise that resolves with fd (file descriptor)
     */
    static async open(path: string, flags?: string, mode?: number): Promise<number> {
        return openFile(path, flags);
    }

    static async close(fd: number): Promise<void> {
        return closeFile(fd);
    }

    /**
     * Writes to an open file
     * @param fd file descriptor
     * @param buffer buffer to write to the file
     * @param offset start byte of the buffer to read from, default is 0
     * @param length amount of bytes to write, default is buffer.byteLength-offset
     * @param position offset from the beginning of the file where this data should be written. If typeof position !== 'number', the data will be written at the current position
     * @returns returns a Promise that resolves with an object containing the amount of bytes written and reference to the used buffer source
     */
    static write(fd: number, buffer: Buffer|TypedArray, offset?:number, length?:number, position?:number): Promise<{ bytesWritten: number, buffer: Buffer|TypedArray }> {
        // NOTE: Changes fs.write behaviour by making offset, length and position optional
        if (typeof offset === 'undefined') { offset = 0; }
        if (typeof length === 'undefined') { length = buffer.byteLength - offset; }
        if (typeof position === 'undefined') { position = null; }
        return write(fd, buffer, offset, length, position);
    }

    /**
     * Asynchronously writes data to a file, replacing the file if it already exists.
     * @param path filename
     * @param data string or binary data to write. if data is a buffer, encoding option is ignored
     * @param options encoding to use or object specifying encoding and/or flag and mode to use.
     * @param options.encoding default is 'utf8'. Not used if data is a buffer
     * @param options.mode
     * @param options.flag see pfs.flags, default is pfs.flags.write ('w')
     * @returns returns a promise that resolves once the file has been written
     */
    static async writeFile(path:string, data: string|Buffer|TypedArray, options?:string|{ encoding?: BufferEncoding, mode?: number, flag?: string }): Promise<void> {
        const flag = (typeof options === 'object' && options.flag) || flags.write;
        if (typeof data === 'string') {
            const encoding = typeof options === 'string' ? options : options?.encoding;
            if (typeof encoding === 'string' && encoding !== 'utf8') { throw new Error(`${encoding} encoding not supported by browser fs`); }
            data = new TextEncoder().encode(data);
        }
        const fd = await openFile(path, flag);
        try {
            await write(fd, data, 0, data.byteLength, null);
        }
        finally {
            await closeFile(fd);
        }
    }

    /**
     * Reads from an open file
     * @param fd file descriptor
     * @param buffer the buffer that the data will be written to
     * @param offset the offset in the buffer to start writing at, defaults to 0
     * @param length an integer specifying the number of bytes to read, defaults to buffer.byteLength-offset
     * @param position specifying where to begin reading from in the file. If position is null, data will be read from the current file position, and the file position will be updated. If position is an integer, the file position will remain unchanged.
     * @returns returns a promise that resolves with the amount of bytes read and a reference to the buffer that was written to
     */
    static read(fd: number, buffer: Buffer|TypedArray, offset?:number, length?:number, position?:number): Promise<{ bytesRead: number, buffer: Buffer|TypedArray|DataView}> {
        // NOTE: Changes fs.read behaviour by making offset, length and position optional
        if (typeof offset === 'undefined') { offset = 0; }
        if (typeof length === 'undefined') { length = buffer.byteLength - offset; }
        if (typeof position === 'undefined') { position = null; }
        return read(fd, buffer, offset, length, position);
    }

    /**
     * Asynchronously reads the entire contents of a file.
     * @param path filename
     * @param options encoding to use or object specifying encoding and/or flag to use. 'utf8' will return the read data as a string
     * @param options.encoding default is null, will return the raw buffer.
     * @param options.flag see pfs.flags, default is pfs.flags.read ('r')
     * @returns returns a promise that resolves with a string if an encoding was specified, or a raw buffer otherwise
     */
    static async readFile(path: string, options?:string|{ encoding: BufferEncoding|null, flag?: string }): Promise<Uint8Array|string> {
        const encoding = typeof options === 'string' ? options : options?.encoding;
        const flag = (typeof options === 'object' && options.flag) || flags.read;
        const fd = await openFile(path, flag);
        let buffer: Uint8Array;
        try {
            const { size } = await currentStat(fds[fd].handle);
            buffer = new Uint8Array(size);
            await read(fd, buffer, 0, size, 0);
        }
        finally {
            await closeFile(fd);
        }
        if (typeof encoding === 'string') {
            return new TextDecoder(encoding).decode(buffer);
        }
        return buffer;
    }

    /**
     * Truncates a file asynchronously
     * @param path
     * @param len byte length the file will be truncated to, default is 0.
     * @returns returns a promise that resolves once the file has been truncated
     */
    static async truncate(path:string, len = 0): Promise<void> {
        const fd = await openFile(path, flags.readAndWrite);
        try {
            await truncate(fd, len);
        }
        finally {
            await closeFile(fd);
        }
    }

    /**
     * Truncates an open file asynchronously
     * @param fd file descriptor
     * @param len byte length the file will be truncated to, default is 0.
     * @returns returns a promise that resolves once the file has been truncated
     */
    static async ftruncate(fd: number, len = 0): Promise<void> {
        await truncate(fd, len);
    }

    /**
     * Reads the contents of a directory. returns a promise that resolves with an array of names or entries
     * @param path
     * @param options can be a string specifying an encoding, or an object with an encoding property specifying the character encoding to use for the filenames passed to the callback.
     * @param options.encoding default 'utf8'
     * @param options.withFileTypes default is false
     * @returns returns a promise that resolves with an array of filenames or entries, excluding directories '.' and '..'.
     */
    static async readdir(path:string, options?:BufferEncoding|{ encoding?: BufferEncoding, withFileTypes?: boolean }): Promise<string[]|DirEntry[]> {
        const entries = await listDirEntries(path);
        if (typeof options === 'object' && options.withFileTypes) {
            return entries;
        }
        return entries.map(e => e.name);
    }

    /**
     * Asynchronously creates a directory. Directories are implicit in the browser fs, this is a no-op
     * @param path
     * @param options
     */
    static async mkdir(path:string, options?: number|{ recursive?: boolean, mode?: number}): Promise<void> {
        // no-op
    }

    /**
     * Asynchronously removes a file. If the file is still open, it can be used until it is closed.
     * @param path
     * @returns returns a promise that resolves once the file has been removed
     */
    static async unlink(path: string): Promise<void> {
        return removeFile(path);
    }

    /**
     * (Alias for unlink) Asynchronously removes a file
     * @param path
     * @returns returns a promise that resolves once the file has been removed
     */
    static rm(path: string) { return this.unlink(path); }

    /**
     * Asynchronously removes a directory
     * @param path
     * @returns returns a promise that resolves once the directory has been removed
     */
    static async rmdir(path: string, options?: { maxRetries?: number, recursive?: boolean, retryDelay?: number }): Promise<void> {
        const entries = await listDirEntries(path);
        if (entries.length > 0 && !options?.recursive) {
            throw fsError('ENOTEMPTY', `directory not empty, rmdir '${path}'`);
        }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                await this.rmdir(`${path}/${entry.name}`, options);
            }
            else {
                await removeFile(`${path}/${entry.name}`);
            }
        }
    }

    /**
     * Asynchronously rename file at oldPath to the pathname provided as newPath.
     * In the case that newPath already exists, it will be overwritten. Open files keep working.
     * @param oldPath
     * @param newPath
     * @returns returns a promise that resolves once the file has been renamed
     */
    static rename(oldPath: string, newPath:string): Promise<void> {
        return rename(oldPath, newPath);
    }

    /**
     * Asynchronous stat(2) - Get file status
     * @param path A path to a file
     * @param options
     * @param options.bigint not supported
     * @returns returns a promise that resolves with the file stats
     */
    static stat(path:string, options?: { bigint?: boolean }): Promise<FileStat> {
        return stat(path);
    }

    /**
     * Asynchronous fsync(2) - synchronize a file's in-core state with the underlying storage device.
     * @param fd A file descriptor
     * @returns returns a promise that resolves when all data is flushed
     */
    static async fsync(fd: number): Promise<void> {
        const desc = fds[fd];
        if (!desc) { throw badFileDescriptor(); }
        if (desc.handle.mode === 'exclusive') {
            await commitWrites(desc.handle);
        }
    }

    /**
     * Asynchronous fdatasync(2) - synchronize a file's in-core state with storage device.
     * @param fd A file descriptor
     * @returns returns a promise that resolves when all data is flushed
     */
    static async fdatasync(fd: number): Promise<void> {
        return this.fsync(fd);
    }

    /**
     * Opens a file and returns a writable stream
     * @param path A path to a file
     * @param options encoding or options
     * @returns Returns a new WriteStream object
     */
    static createWriteStream(path:string, options?: WriteStreamOptions) {
        return new WriteStream(path, options);
    }
}

type WriteStreamOptions = string|Partial<{ flags: string; encoding: BufferEncoding; fd: number; mode: number; autoClose: boolean; emitClose: boolean; start: number; fs: any }>;
class WriteStream extends SimpleEventEmitter {
    private state: {
        bytesWritten: number;
        path: string;
        options: WriteStreamOptions;
        fd: number;
        position: number;
        pendingWrites: number;
        /** writes requested before the file was opened */
        queue: Array<{ chunk: Buffer|TypedArray; callback?: (err?: Error) => void }>;
        fileState: 'opening'|'open'|'closing'|'closed';
    };

    get bytesWritten() {
        return this.state.bytesWritten;
    }

    get path() {
        return this.state.path;
    }

    get pending() {
        return this.state.fileState === 'opening';
    }

    private get autoClose() {
        // Node.js default is true
        return typeof this.state.options !== 'object' || this.state.options.autoClose !== false;
    }

    private get emitClose() {
        // Node.js default is true
        return typeof this.state.options !== 'object' || this.state.options.emitClose !== false;
    }

    constructor(path:string, options?: WriteStreamOptions) {
        super();
        this.state = { bytesWritten: 0, path, options, fd: null, position: 0, pendingWrites: 0, queue: [], fileState: 'opening' };
        this.init(path, options).catch(err => this.emit('error', err));
    }

    private async init(path: string, options: WriteStreamOptions) {
        this.on('error', () => {
            if (this.autoClose && this.state.fileState === 'open') {
                this.close();
            }
        });

        // open file
        const flag = (typeof options === 'object' && options.flags) || flags.write;
        const alreadyOpen = typeof options === 'object' && typeof options.fd === 'number';
        const fd = alreadyOpen ? (options as { fd: number }).fd : await openFile(path, flag);
        const desc = fds[fd];
        if (!desc) {
            throw badFileDescriptor();
        }
        const start = typeof options === 'object' ? options.start : undefined;
        const position = typeof start === 'number' ? start : flag.includes('a') ? (await currentStat(desc.handle)).size : 0;

        this.state.fd = fd;
        this.state.position = position;
        this.state.fileState = 'open';

        // Emit open & ready events
        this.emitOnce('open', fd);
        this.emitOnce('ready');

        // Process writes that were requested while opening
        const queue = this.state.queue.splice(0);
        this.state.pendingWrites -= queue.length;
        queue.forEach(item => this.write(item.chunk, item.callback));
    }

    write(chunk: Buffer|TypedArray, callback?: (err?: Error) => void) {
        const { state } = this;
        const length = chunk.byteLength;

        if (state.fileState === 'closing' || state.fileState === 'closed') {
            const err = new Error('write after end');
            callback?.(err);
            this.emit('error', err);
            return false;
        }
        if (length === 0) {
            callback?.();
        }
        else if (state.fileState === 'opening') {
            // Queue until file is open, like Node.js does
            state.pendingWrites++;
            state.queue.push({ chunk, callback });
        }
        else {
            const position = state.position;
            state.position += length;
            state.pendingWrites++;
            write(state.fd, chunk, 0, length, position)
                .then(({ bytesWritten }) => {
                    state.pendingWrites--;
                    state.bytesWritten += bytesWritten;
                    callback?.();
                    if (state.pendingWrites === 0) {
                        this.emit('drain');
                    }
                })
                .catch(err => {
                    state.pendingWrites--;
                    callback?.(err);
                    this.emit('error', err);
                });
        }
        return state.pendingWrites < 10; // Return true until >= 10 pending writes.
    }

    async end(callback?: () => void): Promise<void>;
    async end(chunk: Buffer|TypedArray, callback?: () => void): Promise<void>;
    async end(...args: any[]) {
        let chunk:Buffer|TypedArray;
        let callback:() => void;
        if (typeof args[0] === 'function') {
            callback = args[0];
        }
        else if (typeof args[0] === 'object') {
            chunk = args[0];
            if (typeof args[1] === 'function') {
                callback = args[1];
            }
        }
        if (chunk) {
            this.write(chunk);
        }
        await this.flush();
        this.emitOnce('finish');
        if (this.autoClose) {
            await this.close(callback);
        }
        else {
            // Leave the file descriptor open, the caller owns it
            this.state.fileState = 'closed';
            callback?.();
        }
    }

    private async flush() {
        while (this.state.pendingWrites > 0) {
            // Wait until all writes are done
            await new Promise(resolve => this.once('drain', resolve));
        }
    }

    async close(callback?: () => void) {
        if (this.state.fileState === 'closed') {
            callback?.();
            return;
        }
        this.state.fileState = 'closing';
        await this.flush();

        // Close it
        await closeFile(this.state.fd);
        this.state.fileState = 'closed';

        if (this.emitClose) {
            this.emitOnce('close');
        }
        callback?.();
    }
}

type FileStat = { size: number, blksize: number, blocks: number, birthtime: Date, ctime: Date, mtime: Date, atime: Date };
type DirEntry = { name: string, isFile(): boolean, isDirectory(): boolean };
type BlockMap = { [blockNr: number]: ArrayBuffer };

/**
 * An open file in this context, shared by all file descriptors that have it open
 */
interface FileHandle {
    /** Id of the file (its "inode") */
    id: string;
    /** Path the file was opened with (for logging) */
    path: string;
    db: IDBDatabase;
    /** Number of open file descriptors */
    refs: number;
    /**
     * exclusive: only this context has the file open: uses the block cache and delayed commits.
     * shared: other contexts have the file open too: all operations go directly to the db.
     */
    mode: 'exclusive' | 'shared';
    /** In exclusive mode: current file stats. In shared mode, only blksize is used: stats are read from the db */
    stat: FileStat;
    cache: SimpleCache<number, ArrayBuffer>;
    uncommitted: { blocks: Map<number, ArrayBuffer>, stat: Partial<FileStat>, timeout?: ReturnType<typeof setTimeout> };
    /** blocks that are being committed to the db */
    committing: Map<number, ArrayBuffer>;
    /** read, write and truncate operations in progress */
    pending: Set<Promise<unknown>>;
    /** Set while switching from exclusive to shared mode, new operations wait for it to finish */
    switching: Promise<void> | null;
    /** Releases the Web Lock held for this file */
    releaseLock: () => void;
    /** Resolves when the Web Lock was released */
    lockReleased: Promise<unknown>;
}

interface FileDescriptor {
    handle: FileHandle;
    /** Current position, used for reads and writes without position */
    position: number;
}

let lastFd = 0;
const fds: { [fd: number]: FileDescriptor } = {};
/** Open files in this context, by file id */
const handles = new Map<string, FileHandle>();
/** Files being opened in this context, by file id */
const opening = new Map<string, Promise<FileHandle>>();
/** Files being closed in this context, resolve once their lock has been released */
const closing = new Map<string, Promise<unknown>>();

const fsError = (code: string, message: string) => {
    const err = new Error(`${code}: ${message}`);
    (err as any).code = code;
    return err;
};

const badFileDescriptor = () => fsError('EBADF', 'bad file descriptor');

const normalizePath = (path: string) => {
    const parts = [] as string[];
    for (const part of path.replace(/\\/g, '/').split('/')) {
        if (part === '' || part === '.') { continue; }
        if (part === '..') { parts.pop(); continue; }
        parts.push(part);
    }
    return parts.join('/');
};

// IndexedDB helpers

const requestResult = <T>(req: IDBRequest<T>) => {
    return new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
};

/**
 * Returns a promise that resolves when the transaction completed, and rejects if it failed or was aborted
 */
const transactionDone = (tx: IDBTransaction) => {
    return new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
};

/**
 * Commits the transaction (if supported) and waits until it completed. Do not add requests to the transaction after calling this.
 */
const commitTransaction = async (tx: IDBTransaction, done = transactionDone(tx)) => {
    tx.commit?.();
    await done;
};

const openDatabase = (name: string, upgrade: (db: IDBDatabase) => void) => {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => upgrade(req.result);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(fsError('EBUSY', `opening "${name}" is blocked`));
    });
};

// Directory

let directoryDb: Promise<IDBDatabase>;
const getDirectory = () => {
    if (!directoryDb) {
        directoryDb = openDatabase(DIRECTORY_DB_NAME, db => {
            db.createObjectStore('files');
            db.createObjectStore('orphans');
        });
        // Remove storage of files that were removed or replaced earlier, but could not be deleted at that time
        directoryDb.then(() => collectOrphans()).catch(err => console.error('Error removing orphaned files:', err));
    }
    return directoryDb;
};

/**
 * Looks up the file id for given path, creating the file if it does not exist and flag allows it
 */
const directoryOpen = async (path: string, flag: string) => {
    const db = await getDirectory();
    const tx = db.transaction('files', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('files');
    let entry = await requestResult(store.get(path)) as { id: string } | undefined;
    if (!entry && flag.startsWith('r')) {
        tx.abort();
        done.catch(() => { /* aborted */ });
        throw fsError('ENOENT', `no such file or directory, open '${path}'`);
    }
    if (entry && flag.includes('x')) {
        tx.abort();
        done.catch(() => { /* aborted */ });
        throw fsError('EEXIST', `file already exists, open '${path}'`);
    }
    if (!entry) {
        entry = { id: ID.generate() };
        store.put(entry, path);
    }
    await commitTransaction(tx, done);
    return entry.id;
};

/**
 * Removes the file at given path from the directory, and marks it as orphan so its storage will be deleted once it is not used anymore
 */
const directoryRemove = async (path: string) => {
    const db = await getDirectory();
    const tx = db.transaction(['files', 'orphans'], 'readwrite');
    const done = transactionDone(tx);
    const files = tx.objectStore('files');
    const entry = await requestResult(files.get(path)) as { id: string } | undefined;
    if (!entry) {
        tx.abort();
        done.catch(() => { /* aborted */ });
        throw fsError('ENOENT', `no such file or directory, unlink '${path}'`);
    }
    files.delete(path);
    tx.objectStore('orphans').put(true, entry.id);
    await commitTransaction(tx, done);
    return entry.id;
};

/**
 * Moves a file in the directory, returns the id of the file that was replaced (if any)
 */
const directoryRename = async (oldPath: string, newPath: string) => {
    const db = await getDirectory();
    const tx = db.transaction(['files', 'orphans'], 'readwrite');
    const done = transactionDone(tx);
    const files = tx.objectStore('files');
    const [entry, replaced] = await Promise.all([
        requestResult(files.get(oldPath)) as Promise<{ id: string } | undefined>,
        requestResult(files.get(newPath)) as Promise<{ id: string } | undefined>,
    ]);
    if (!entry) {
        tx.abort();
        done.catch(() => { /* aborted */ });
        throw fsError('ENOENT', `no such file or directory, rename '${oldPath}' -> '${newPath}'`);
    }
    if (oldPath === newPath) {
        await commitTransaction(tx, done);
        return null;
    }
    files.put(entry, newPath);
    files.delete(oldPath);
    if (replaced) {
        tx.objectStore('orphans').put(true, replaced.id);
    }
    await commitTransaction(tx, done);
    return replaced?.id ?? null;
};

const directoryKeys = async (prefix: string) => {
    const db = await getDirectory();
    const tx = db.transaction('files', 'readonly');
    const range = prefix ? IDBKeyRange.bound(prefix, prefix + '￿') : undefined;
    return await requestResult(tx.objectStore('files').getAllKeys(range)) as string[];
};

const exists = async (path: string) => {
    path = normalizePath(path);
    if (path === '') { return true; }
    const db = await getDirectory();
    const tx = db.transaction('files', 'readonly');
    const store = tx.objectStore('files');
    const [fileCount, dirCount] = await Promise.all([
        requestResult(store.count(path)),
        requestResult(store.count(IDBKeyRange.bound(path + '/', path + '/￿'))),
    ]);
    return fileCount > 0 || dirCount > 0;
};

const listDirEntries = async (path: string) => {
    path = normalizePath(path);
    const prefix = path ? `${path}/` : '';
    const keys = await directoryKeys(prefix);
    const entries: DirEntry[] = [];
    for (const key of keys) {
        const name = key.slice(prefix.length);
        if (name.includes('/')) {
            const dirName = name.slice(0, name.indexOf('/'));
            entries.find(e => e.name === dirName) || entries.push({ name: dirName, isFile: () => false, isDirectory: () => true });
        }
        else {
            entries.push({ name, isFile: () => true, isDirectory: () => false });
        }
    }
    return entries;
};

/**
 * Deletes the storage of an orphaned file, unless it is still open in this context (it will be deleted when closed).
 * If other contexts still have it open, IndexedDB postpones the deletion until they closed it.
 */
const deleteFileStorage = (id: string) => {
    if (handles.has(id) || opening.has(id)) { return; }
    const req = indexedDB.deleteDatabase(FILE_DB_PREFIX + id);
    req.onsuccess = async () => {
        try {
            const db = await getDirectory();
            const tx = db.transaction('orphans', 'readwrite');
            tx.objectStore('orphans').delete(id);
            await commitTransaction(tx);
        }
        catch (err) {
            console.error(`Error removing orphan ${id}:`, err);
        }
    };
    req.onerror = () => console.error(`Error deleting storage of removed file ${id}:`, req.error);
};

const isOrphan = async (id: string) => {
    const db = await getDirectory();
    const tx = db.transaction('orphans', 'readonly');
    return (await requestResult(tx.objectStore('orphans').count(id))) > 0;
};

const collectOrphans = async () => {
    const db = await getDirectory();
    const tx = db.transaction('orphans', 'readonly');
    const ids = await requestResult(tx.objectStore('orphans').getAllKeys()) as string[];
    ids.forEach(id => deleteFileStorage(id));
};

const removeFile = async (path: string) => {
    const id = await directoryRemove(normalizePath(path));
    deleteFileStorage(id);
};

const rename = async (oldPath: string, newPath: string) => {
    const replacedId = await directoryRename(normalizePath(oldPath), normalizePath(newPath));
    if (replacedId) {
        deleteFileStorage(replacedId);
    }
};

// Sharing files with other contexts

const webLocks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
let channel: BroadcastChannel;
const getChannel = () => {
    if (!channel) {
        channel = new BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = (event: MessageEvent) => {
            const message = event.data as { type: string, id: string };
            if (message?.type === 'share') {
                // Another context opened a file we have open exclusively
                const handle = handles.get(message.id) ?? exclusiveOpening.get(message.id);
                handle && switchToShared(handle);
            }
        };
    }
    return channel;
};
/** Handles that got an exclusive lock, but are not done opening yet */
const exclusiveOpening = new Map<string, FileHandle>();

const requestLock = (handle: FileHandle, mode: LockMode, ifAvailable = false) => {
    return new Promise<boolean>((resolve, reject) => {
        handle.lockReleased = webLocks.request(LOCK_PREFIX + handle.id, { mode, ifAvailable }, lock => {
            if (!lock) {
                resolve(false);
                return;
            }
            const held = new Promise<void>(release => { handle.releaseLock = release; });
            resolve(true);
            return held;
        }).catch(err => {
            reject(err);
        });
    });
};

/**
 * Determines whether the file can be used exclusively (with cache), or has to be shared with other contexts
 */
const acquireAccess = async (handle: FileHandle) => {
    if (!webLocks || typeof BroadcastChannel === 'undefined') {
        handle.mode = 'shared';
        return;
    }
    getChannel();
    exclusiveOpening.set(handle.id, handle);
    const exclusive = await requestLock(handle, 'exclusive', true);
    if (exclusive) {
        // We're the only context that has the file open. (exclusiveOpening is cleared once the handle is open,
        // a share request received before that time switches it to shared mode)
        return;
    }
    exclusiveOpening.delete(handle.id);

    // Another context has the file open. Ask it to share the file, and wait until we get a shared lock.
    // A context that has the file open exclusively only releases its lock after committing pending writes and
    // switching to shared mode, so all data is in the db once we get our shared lock.
    handle.mode = 'shared';
    getChannel().postMessage({ type: 'share', id: handle.id });
    const warning = setTimeout(() => {
        console.warn(`Waiting for another tab or worker to share file "${handle.path}"`);
    }, SHARE_WAIT_WARNING);
    try {
        await requestLock(handle, 'shared');
    }
    finally {
        clearTimeout(warning);
    }
};

const switchToShared = (handle: FileHandle) => {
    if (handle.mode !== 'exclusive' || handle.switching) { return; }
    DEBUG_MODE && console.warn(`${handle.path}: switching to shared mode`);
    handle.switching = (async () => {
        // Let operations in progress finish, new operations wait until switching is done
        await Promise.allSettled([...handle.pending]);
        clearTimeout(handle.uncommitted.timeout);
        await commitWrites(handle);
        handle.cache = createCache();
        handle.mode = 'shared';

        // Request a shared lock before releasing our exclusive lock, so we're queued together with the requesting context
        const releaseExclusive = handle.releaseLock;
        const shared = requestLock(handle, 'shared');
        releaseExclusive();
        await shared;
    })().finally(() => {
        handle.switching = null;
    });
};

// Opening and closing files

const createCache = () => new SimpleCache<number, ArrayBuffer>({ cloneValues: false, maxEntries: MAX_CACHE_ENTRIES });

const initStat = async (handle: FileHandle) => {
    const tx = handle.db.transaction('stat', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('stat');
    const stat = await readStat(store);
    if (stat.birthtime === null) {
        // New file
        const now = new Date();
        Object.assign(stat, { birthtime: now, ctime: now, mtime: now, atime: now, size: 0, blocks: 0, blksize: BLOCK_SIZE });
        for (const key of Object.keys(stat) as Array<keyof FileStat>) {
            store.put(stat[key], key);
        }
    }
    await commitTransaction(tx, done);
    return stat;
};

const readStat = async (store: IDBObjectStore) => {
    const stat: FileStat = { size: 0, blksize: 0, blocks: 0, birthtime: null, ctime: null, mtime: null, atime: null };
    await Promise.all((Object.keys(stat) as Array<keyof FileStat>).map(async key => {
        const val = await requestResult(store.get(key));
        if (typeof val !== 'undefined') { (stat as any)[key] = val; }
    }));
    return stat;
};

/**
 * Gets the current file stats: from memory in exclusive mode, from the db in shared mode
 */
const currentStat = async (handle: FileHandle) => {
    if (handle.mode === 'exclusive') {
        return { ...handle.stat };
    }
    const tx = handle.db.transaction('stat', 'readonly');
    return await readStat(tx.objectStore('stat'));
};

const getHandle = async (id: string, path: string) => {
    const existing = handles.get(id);
    if (existing) { return existing; }
    const pendingOpen = opening.get(id);
    if (pendingOpen) { return pendingOpen; }

    const promise = (async () => {
        // If the file is being closed in this context, wait for it to release its lock
        await closing.get(id);
        const db = await openDatabase(FILE_DB_PREFIX + id, db => {
            db.createObjectStore('stat');
            db.createObjectStore('data');
        });
        const handle: FileHandle = {
            id, path, db, refs: 0, mode: 'exclusive', stat: null, cache: createCache(),
            uncommitted: { blocks: new Map(), stat: {} }, committing: new Map(), pending: new Set(),
            switching: null, releaseLock: () => { /* no lock */ }, lockReleased: Promise.resolve(),
        };
        try {
            await acquireAccess(handle);
            handle.stat = await initStat(handle);
        }
        catch (err) {
            exclusiveOpening.delete(id);
            handle.releaseLock();
            db.close();
            throw err;
        }
        handles.set(id, handle);
        exclusiveOpening.delete(id);
        return handle;
    })();
    opening.set(id, promise);
    try {
        return await promise;
    }
    finally {
        opening.delete(id);
    }
};

const openFile = async (path: string, flag: string = flags.read): Promise<number> => {
    const id = await directoryOpen(normalizePath(path), flag);
    const handle = await getHandle(id, path);
    handle.refs++;
    const fd = ++lastFd;
    fds[fd] = { handle, position: 0 };
    try {
        if (flag.startsWith('w')) {
            await truncate(fd, 0);
        }
        else if (flag.startsWith('a')) {
            fds[fd].position = (await currentStat(handle)).size;
        }
    }
    catch (err) {
        await closeFile(fd);
        throw err;
    }
    return fd;
};

const closeFile = async (fd: number) => {
    const desc = fds[fd];
    if (!desc) { throw badFileDescriptor(); }
    // Remove fd first, so new operations on it fail. Operations in progress are allowed to finish (like Node.js)
    delete fds[fd];
    const { handle } = desc;
    handle.refs--;
    if (handle.refs > 0) { return; }

    // Last file descriptor of this file was closed
    while (handle.pending.size > 0) {
        await Promise.allSettled([...handle.pending]);
    }
    await handle.switching;
    if (handle.mode === 'exclusive') {
        clearTimeout(handle.uncommitted.timeout);
        await commitWrites(handle);
    }
    if (handle.refs > 0) {
        // File was opened again in the meantime
        return;
    }
    DEBUG_MODE && console.warn(`${handle.path} closing`);
    handles.delete(handle.id);
    handle.db.close();
    handle.releaseLock();
    const released = handle.lockReleased.catch(() => { /* ignore */ });
    closing.set(handle.id, released);
    released.then(() => {
        if (closing.get(handle.id) === released) { closing.delete(handle.id); }
    });

    // Delete its storage if the file was removed or replaced while it was open
    if (await isOrphan(handle.id)) {
        deleteFileStorage(handle.id);
    }
};

const stat = async (path: string): Promise<FileStat> => {
    const fd = await openFile(path, flags.read);
    try {
        return await currentStat(fds[fd].handle);
    }
    finally {
        await closeFile(fd);
    }
};

// Commit pending writes when the page is hidden or unloaded (best effort, the page might be killed)
if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', () => {
        handles.forEach(handle => {
            if (handle.mode === 'exclusive') { commitWrites(handle).catch(() => { /* ignore */ }); }
        });
    });
}

// Reading and writing

/**
 * Runs a read, write or truncate operation on an open file, keeping track of it so closeFile can wait for it to finish.
 * (Node.js completes operations that are already in progress when a file is closed)
 */
const tracked = <T>(fd: number, operation: (desc: FileDescriptor) => Promise<T>): Promise<T> => {
    const desc = fds[fd];
    if (!desc) { return Promise.reject(badFileDescriptor()); }
    const { handle } = desc;
    const promise = handle.switching
        ? handle.switching.then(() => operation(desc))
        : operation(desc);
    handle.pending.add(promise);
    const done = () => { handle.pending.delete(promise); };
    promise.then(done, done);
    return promise;
};

const write = (fd: number, buffer: Buffer|TypedArray, offset: number, length: number, position: number|null) => tracked(fd, desc => {
    if (position === null || position === -1) {
        // Reserve the range synchronously, so concurrent writes without position don't overwrite each other
        position = desc.position;
        desc.position += length;
    }
    return desc.handle.mode === 'shared'
        ? sharedWrite(desc.handle, buffer, offset, length, position)
        : exclusiveWrite(desc.handle, buffer, offset, length, position);
});

const read = (fd: number, buffer: Buffer|TypedArray, offset: number, length: number, position: number|null) => tracked(fd, async desc => {
    const updatePosition = position === null || position === -1;
    if (updatePosition) {
        position = desc.position;
    }
    const result = desc.handle.mode === 'shared'
        ? await sharedRead(desc.handle, buffer, offset, length, position)
        : await exclusiveRead(desc.handle, buffer, offset, length, position);
    if (updatePosition) {
        desc.position += result.bytesRead;
    }
    return result;
});

const truncate = (fd: number, len: number) => tracked(fd, desc => {
    return desc.handle.mode === 'shared'
        ? sharedTruncate(desc.handle, len)
        : exclusiveTruncate(desc.handle, len);
});

const getBlockAndOffset = (blockSize: number, position: number) => {
    const offset = position % blockSize;
    const block = (position - offset) / blockSize;
    return { block, offset };
};

/** Returns the start and end block (and offsets) of a range */
const getBlockRange = (blockSize: number, position: number, length: number) => {
    const start = getBlockAndOffset(blockSize, position);
    const end = getBlockAndOffset(blockSize, position + length);
    if (end.offset === 0) {
        end.block--;
        end.offset = blockSize;
    }
    return { start, end };
};

/** Index of the last block for given file size, -1 for an empty file */
const lastBlockNr = (blockSize: number, size: number) => size === 0 ? -1 : Math.floor((size - 1) / blockSize);

const lockBlocks = (handle: FileHandle, from: number, to: number, shared: boolean): Promise<ThreadSafeLock2[]> => {
    // Lock the blocks we'll be reading/writing.
    // All lock requests must be queued synchronously (no await in between), so that overlapping
    // reads/writes are granted in the order they were issued, just like Node.js fs does in practice.
    const requests: Array<Promise<ThreadSafeLock2>> = [];
    for (let i = from; i <= to; i++) {
        requests.push(ThreadSafe2.lock(`${handle.db.name}-block${i}`, shared));
    }
    return Promise.all(requests);
};

/** Copies data from the source buffer into the blocks */
const writeToBlocks = (blocks: BlockMap, blockSize: number, start: { block: number, offset: number }, end: { block: number, offset: number }, buffer: Buffer|TypedArray, offset: number) => {
    let bytesWritten = 0;
    for (let blockNr = start.block; blockNr <= end.block; blockNr++) {
        const length = blockSize - (blockNr === start.block ? start.offset : 0) - (blockNr === end.block ? blockSize - end.offset : 0);
        const data = new Uint8Array(buffer.buffer, buffer.byteOffset + offset + bytesWritten, length);
        new Uint8Array(blocks[blockNr]).set(data, blockNr === start.block ? start.offset : 0);
        bytesWritten += length;
    }
    return bytesWritten;
};

/** Copies data from the blocks into the target buffer. Missing blocks are read as zeroes */
const readFromBlocks = (blocks: BlockMap, blockSize: number, start: { block: number, offset: number }, buffer: Buffer|TypedArray, offset: number, length: number) => {
    const target = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
    let bytesRead = 0;
    for (let blockNr = start.block; bytesRead < length; blockNr++) {
        const blockOffset = blockNr === start.block ? start.offset : 0;
        const n = Math.min(blockSize - blockOffset, length - bytesRead);
        if (blocks[blockNr]) {
            target.set(new Uint8Array(blocks[blockNr], blockOffset, n), bytesRead);
        }
        else {
            target.fill(0, bytesRead, bytesRead + n);
        }
        bytesRead += n;
    }
    return bytesRead;
};

// Shared mode: every operation is a single IndexedDB transaction

const sharedWrite = async (handle: FileHandle, buffer: Buffer|TypedArray, offset: number, length: number, position: number) => {
    const { blksize } = handle.stat;
    const { start, end } = getBlockRange(blksize, position, length);
    const blockLocks = await lockBlocks(handle, start.block, end.block, false);
    try {
        const tx = handle.db.transaction(['data', 'stat'], 'readwrite');
        const done = transactionDone(tx);
        const dataStore = tx.objectStore('data'), statStore = tx.objectStore('stat');
        const blockNrs = Array.from({ length: end.block - start.block + 1 }, (_, i) => start.block + i);
        const [size, ...loaded] = await Promise.all([
            requestResult(statStore.get('size')) as Promise<number>,
            ...blockNrs.map(nr => requestResult(dataStore.get(nr)) as Promise<ArrayBuffer>),
        ]);
        const blocks: BlockMap = {};
        blockNrs.forEach((nr, i) => blocks[nr] = loaded[i] ?? new ArrayBuffer(blksize));
        const bytesWritten = writeToBlocks(blocks, blksize, start, end, buffer, offset);
        blockNrs.forEach(nr => dataStore.put(blocks[nr], nr));
        if (position + bytesWritten > (size ?? 0)) {
            statStore.put(position + bytesWritten, 'size');
            statStore.put(end.block + 1, 'blocks');
        }
        statStore.put(new Date(), 'mtime');
        await commitTransaction(tx, done);
        return { bytesWritten, buffer };
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

const sharedRead = async (handle: FileHandle, buffer: Buffer|TypedArray, offset: number, length: number, position: number) => {
    const { blksize } = handle.stat;
    const { start, end } = getBlockRange(blksize, position, length);
    const blockLocks = await lockBlocks(handle, start.block, end.block, true);
    try {
        const tx = handle.db.transaction(['data', 'stat'], 'readonly');
        const dataStore = tx.objectStore('data');
        const blockNrs = Array.from({ length: end.block - start.block + 1 }, (_, i) => start.block + i);
        const [size, ...loaded] = await Promise.all([
            requestResult(tx.objectStore('stat').get('size')) as Promise<number>,
            ...blockNrs.map(nr => requestResult(dataStore.get(nr)) as Promise<ArrayBuffer>),
        ]);
        const blocks: BlockMap = {};
        blockNrs.forEach((nr, i) => { if (loaded[i]) { blocks[nr] = loaded[i]; } });
        const bytesToRead = Math.max(0, Math.min(length, (size ?? 0) - position));
        const bytesRead = readFromBlocks(blocks, blksize, start, buffer, offset, bytesToRead);
        return { bytesRead, buffer };
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

const sharedTruncate = async (handle: FileHandle, len: number) => {
    const { blksize } = handle.stat;
    // Lock affected blocks before starting the transaction: a transaction auto-commits if we await something else.
    // (Block locks only order operations within this context, transactions are atomic across contexts)
    const { size: currentSize } = await currentStat(handle);
    const lockFrom = Math.max(0, lastBlockNr(blksize, Math.min(currentSize, len)));
    const lockTo = Math.max(lockFrom, lastBlockNr(blksize, Math.max(currentSize, len)));
    const blockLocks = await lockBlocks(handle, lockFrom, lockTo, false);
    try {
        const tx = handle.db.transaction(['data', 'stat'], 'readwrite');
        const done = transactionDone(tx);
        const dataStore = tx.objectStore('data'), statStore = tx.objectStore('stat');
        const size = (await requestResult(statStore.get('size')) as number) ?? 0;
        if (len < size) {
            // Remove blocks beyond the new size, zero the tail of the new last block
            const from = lastBlockNr(blksize, len) + 1;
            if (len % blksize !== 0) {
                const partial = from - 1;
                const block = await requestResult(dataStore.get(partial)) as ArrayBuffer;
                if (block) {
                    new Uint8Array(block, len % blksize).fill(0);
                    dataStore.put(block, partial);
                }
            }
            dataStore.delete(IDBKeyRange.lowerBound(from));
        }
        if (len !== size) {
            // When growing, missing blocks are read as zeroes, no need to add them
            statStore.put(len, 'size');
            statStore.put(lastBlockNr(blksize, len) + 1, 'blocks');
            statStore.put(new Date(), 'mtime');
        }
        await commitTransaction(tx, done);
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

// Exclusive mode: uses a block cache and delayed commits

const exclusiveWrite = async (handle: FileHandle, buffer: Buffer|TypedArray, offset: number, length: number, position: number) => {
    DEBUG_MODE && console.warn(`File ${handle.path}: Writing ${length} bytes at position ${position}`);
    const { blksize } = handle.stat;
    const { start, end } = getBlockRange(blksize, position, length);
    const blockLocks = await lockBlocks(handle, start.block, end.block, false);
    try {
        const blocks = await loadBlocks(handle, start.block, end.block, true);
        const bytesWritten = writeToBlocks(blocks, blksize, start, end, buffer, offset);
        const statUpdates: Partial<FileStat> = { mtime: new Date() };
        if (position + bytesWritten > handle.stat.size) {
            statUpdates.size = position + bytesWritten;
            statUpdates.blocks = end.block + 1;
        }
        Object.assign(handle.stat, statUpdates);
        Object.assign(handle.uncommitted.stat, statUpdates);
        await writeBlocks(handle, blocks);
        return { bytesWritten, buffer };
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

const exclusiveRead = async (handle: FileHandle, buffer: Buffer|TypedArray, offset: number, length: number, position: number) => {
    const { blksize } = handle.stat;
    const { start, end } = getBlockRange(blksize, position, length);
    const blockLocks = await lockBlocks(handle, start.block, end.block, true);
    try {
        const blocks = await loadBlocks(handle, start.block, end.block, false);
        // Copy before releasing the locks: cached blocks are modified in place by writes
        const bytesToRead = Math.max(0, Math.min(length, handle.stat.size - position));
        const bytesRead = readFromBlocks(blocks, blksize, start, buffer, offset, bytesToRead);
        return { bytesRead, buffer };
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

const exclusiveTruncate = async (handle: FileHandle, len: number) => {
    const { blksize, size } = handle.stat;
    if (size === len) { return; }
    const statUpdates: Partial<FileStat> = { size: len, blocks: lastBlockNr(blksize, len) + 1, mtime: new Date() };
    if (len > size) {
        // File grows: missing blocks are read as zeroes, no need to add them
        Object.assign(handle.stat, statUpdates);
        Object.assign(handle.uncommitted.stat, statUpdates);
        scheduleCommit(handle);
        return;
    }

    // File shrinks. Lock affected blocks, commit pending writes so all blocks are in the db,
    // then remove blocks beyond the new size and zero the tail of the new last block, in one transaction with the new size
    const from = lastBlockNr(blksize, len) + 1; // first block to remove
    const partial = len % blksize !== 0 ? from - 1 : -1; // block to zero partially
    const lockFrom = partial >= 0 ? partial : from;
    const lockTo = Math.max(lastBlockNr(blksize, size), handle.stat.blocks - 1, lockFrom);
    const blockLocks = await lockBlocks(handle, lockFrom, lockTo, false);
    try {
        await commitWrites(handle);
        for (let nr = lockFrom; nr <= lockTo; nr++) {
            handle.cache.remove(nr);
        }
        const tx = handle.db.transaction(['data', 'stat'], 'readwrite');
        const done = transactionDone(tx);
        const dataStore = tx.objectStore('data'), statStore = tx.objectStore('stat');
        if (partial >= 0) {
            const block = await requestResult(dataStore.get(partial)) as ArrayBuffer;
            if (block) {
                new Uint8Array(block, len % blksize).fill(0);
                dataStore.put(block, partial);
            }
        }
        dataStore.delete(IDBKeyRange.lowerBound(from));
        for (const key of Object.keys(statUpdates) as Array<keyof FileStat>) {
            statStore.put(statUpdates[key], key);
        }
        await commitTransaction(tx, done);
        Object.assign(handle.stat, statUpdates);
    }
    finally {
        blockLocks.forEach(lock => lock.release());
    }
};

const loadBlocks = async (handle: FileHandle, start: number, end: number, addMissingBlocks = false) => {
    const blocks: BlockMap = {};

    // Prevent multiple simultanious db lookups of the same uncached blocks
    const lookupLocks = new Map<number, ThreadSafeLock2>();
    for (let i = start; i <= end; i++) {
        lookupLocks.set(i, await ThreadSafe2.lock(`${handle.db.name}-lookup-${i}`, false));
    }
    try {
        const load = [] as number[];
        for (let i = start; i <= end; i++) {
            const block = handle.uncommitted.blocks.get(i) ?? handle.committing.get(i) ?? (handle.cache.has(i) ? handle.cache.get(i) : undefined);
            if (block) {
                blocks[i] = block;
            }
            else {
                load.push(i);
            }
        }
        if (load.length > 0) {
            DEBUG_MODE && console.warn(`${handle.path}: cache miss on blocks ${load.join(',')} of requested ${start}-${end}`);
            const tx = handle.db.transaction('data', 'readonly');
            const store = tx.objectStore('data');
            const loaded = await Promise.all(load.map(nr => requestResult(store.get(nr)) as Promise<ArrayBuffer>));
            load.forEach((nr, i) => {
                let block = loaded[i];
                if (!block && addMissingBlocks) {
                    // Each block must get its own ArrayBuffer, blocks are cached and modified in place
                    block = new ArrayBuffer(handle.stat.blksize);
                }
                if (block) {
                    blocks[nr] = block;
                    handle.cache.set(nr, block);
                }
            });
        }
        return blocks;
    }
    finally {
        lookupLocks.forEach(lock => lock.release());
    }
};

const writeBlocks = (handle: FileHandle, blocks: BlockMap) => {
    for (const key of Object.keys(blocks)) {
        const nr = +key;
        handle.uncommitted.blocks.set(nr, blocks[nr]);
        handle.cache.set(nr, blocks[nr]);
    }
    return scheduleCommit(handle);
};

const scheduleCommit = (handle: FileHandle) => {
    clearTimeout(handle.uncommitted.timeout);
    if (handle.uncommitted.blocks.size > MAX_UNCOMMITTED_BLOCKS) {
        // Commit now
        return commitWrites(handle);
    }
    handle.uncommitted.timeout = setTimeout(() => {
        commitWrites(handle).catch(err => console.error(err));
    }, COMMIT_TIMEOUT);
};

/**
 * Writes uncommitted blocks and stats to the db, in a single transaction
 */
const commitWrites = async (handle: FileHandle) => {
    const lock = await ThreadSafe2.lock(`${handle.db.name}-commit`);
    const blocks = new Map(handle.uncommitted.blocks);
    const stat = handle.uncommitted.stat;
    try {
        if (blocks.size === 0 && Object.keys(stat).length === 0) { return; }
        // Keep blocks available for reads until they have been written to the db
        blocks.forEach((block, nr) => handle.committing.set(nr, block));
        handle.uncommitted.blocks.clear();
        handle.uncommitted.stat = {};

        DEBUG_MODE && console.warn(`${handle.path}: committing ${blocks.size} blocks`);
        const tx = handle.db.transaction(['data', 'stat'], 'readwrite');
        const done = transactionDone(tx);
        const dataStore = tx.objectStore('data'), statStore = tx.objectStore('stat');
        blocks.forEach((block, nr) => dataStore.put(block, nr)); // put clones the data synchronously
        for (const key of Object.keys(stat) as Array<keyof FileStat>) {
            statStore.put(stat[key], key);
        }
        await commitTransaction(tx, done);
    }
    catch (err) {
        throw new Error(`CRITICAL: Failed to commit ${blocks.size} blocks to ${handle.path}: ${err.message}`);
    }
    finally {
        blocks.forEach((block, nr) => {
            if (handle.committing.get(nr) === block) { handle.committing.delete(nr); }
        });
        lock.release();
    }
};
