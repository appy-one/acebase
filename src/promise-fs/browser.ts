import { SimpleCache, SimpleEventEmitter } from 'acebase-core';
import { flags } from './flags.js';
import { ThreadSafe2, ThreadSafeLock2 } from '../thread-safe.js';

export type TypedArray = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | BigUint64Array | BigInt64Array;

// Work in progress: browser fs implementation for working with large binary files
// TODO:
// - add cache options:
//   - cache.limit: limit cache memory used
//   - cache.enabled: enable/disable cache
//   - cache.time: seconds to keep in cache
// - multiple tabs detection, setup IPC channel

const DEBUG_MODE = false;
const USE_CACHE = true;
const MAX_UNCOMMITTED_BLOCKS = 64; // max number of uncommitted block writes before forcing immediate commit (64 = 512KB with 8192b sized blocks)
const COMMIT_TIMEOUT = 500; // ms after last write
const BLOCK_SIZE = 8192; // or 4096
const REMOVE_BLOCKED_TIMEOUT = 10000; // ms to wait for open connections to close before failing to remove a file
const MAX_CACHE_ENTRIES = 1000;  // 8MB cache with blocksize 8192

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
    static get hasFileSystem() { return true; } // Yeah!
    static get fs(): null { return null; }
    static get flags() {
        return flags;
    }

    static async exists(path: string): Promise<boolean> {
        return exists(path);
    }

    static async open(path: string, flags?:string, mode?:number): Promise<number> {
        // TODO: flags, mode
        return await openFile(path, flags);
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
     * @param path filename or file descriptor
     * @param data string or binary data to write. if data is a buffer, encoding option is ignored
     * @param options encoding to use or object specifying encoding and/or flag and mode to use.
     * @param options.encoding default is 'utf8'. Not used if data is a buffer
     * @param options.mode
     * @param options.flag see pfs.flags, default is pfs.flags.write ('w')
     * @returns returns a promise that resolves once the file has been written
     */
    static async writeFile(path:string, data: string|Buffer|TypedArray, options?:string|{ encoding?: BufferEncoding, mode?: number, flag?: string }): Promise<void> {
        const flag = (typeof options === 'object' && options.flag) || flags.write;
        const fd = await openFile(path, flag);
        await truncate(fd, 0);
        if (typeof data === 'string') {
            const encoding = typeof options === 'string' ? options : options?.encoding;
            if (typeof encoding === 'string' && encoding !== 'utf8') { throw new Error(`${encoding} encoding not supported by browser fs`); }
            const encoder = new TextEncoder();
            data = encoder.encode(data);
        }
        await write(fd, data, 0, data.byteLength, 0);
        await closeFile(fd);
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
        if (typeof length === 'undefined') { length = buffer.byteLength; }
        if (typeof position === 'undefined') { position = null; }
        return read(fd, buffer, offset, length, position);
    }

    /**
     * Asynchronously reads the entire contents of a file.
     * @param path filename or file descriptor
     * @param options encoding to use or object specifying encoding and/or flag to use. 'utf8' will return the read data as a string
     * @param options.encoding default is null, will return the raw buffer.
     * @param options.flag see pfs.flags, default is pfs.flags.read ('r')
     * @returns returns a promise that resolves with a string if an encoding was specified, or a raw buffer otherwise
     */
    static async readFile(path: string, options?:string|{ encoding: BufferEncoding|null, flag?: string }): Promise<Uint8Array|string> {
        const fd = await openFile(path, flags.read);
        const encoding = typeof options === 'string' ? options : options?.encoding;
        const size = openFiles[fd].stat.size;
        const buffer = new Uint8Array(size); // Buffer.alloc(size);
        await read(fd, buffer, 0, size, 0);
        await closeFile(fd);
        if (typeof encoding === 'string') {
            const decoder = new TextDecoder(encoding);
            return decoder.decode(buffer);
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
        const fd = await openFile(path, flags.write);
        await truncate(fd, len);
        await closeFile(fd);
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
     * @param options can be a string specifying an encoding, or an object with an encoding property specifying the character encoding to use for the filenames passed to the callback. If the encoding is set to 'buffer', the filenames returned will be passed as Buffer objects.
     * @param options.encoding default 'utf8'
     * @param options.withFileTypes default is false
     * @returns returns a promise that resolves with an array of filenames or entries, excluding directories '.' and '..'.
     */
    static async readdir(path:string, options?:BufferEncoding|{ encoding?: BufferEncoding, withFileTypes?: false }): Promise<string[]|{ name: string, isFile(): boolean, isDirectory(): boolean }[]> {
        const entries = await listDirEntries(path);
        if (typeof options === 'undefined' || (typeof options === 'object' && !options.withFileTypes)) {
            return entries.map(e => e.name);
        }
        return entries;
    }

    /**
     * Asynchronously creates a directory
     * @param path
     * @param options optional, can be an integer specifying mode (permission and sticky bits), or an object with a mode property and a recursive property indicating whether parent folders should be created.
     * @param options.recursive default is false
     * @param options.mode Not supported on Windows. default is 0o777
     * @returns returns a promise that resolves once the dir has been created
     */
    static async mkdir(path:string, options?: number|{ recursive?: boolean, mode?: number}): Promise<void> {
        // noop
    }

    /**
     * Asynchronously removes a file or symbolic link
     * @param path
     * @returns returns a promise that resolves once the file has been removed
     */
    static async unlink(path: string): Promise<void> {
        return removeFile(path);
    }

    /**
     * (Alias for unlink) Asynchronously removes a file or symbolic link
     * @param path
     * @returns returns a promise that resolves once the file has been removed
     */
    static rm(path: string) { return this.unlink(path); }

    /**
     * Asynchronously removes a file or symbolic link
     * @param path
     * @returns returns a promise that resolves once the file has been removed
     */
    static async rmdir(path: string, options?: { maxRetries?: number, recursive?: boolean, retryDelay?: number }): Promise<void> {
        const entries = await listDirEntries(path);
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!options?.recursive) {
                    const err = new Error('Directory not empty');
                    (err as any).code = 'ENOTEMPTY';
                    throw err;
                }
                await this.rmdir(`${path}/${entry.name}`, options);
            }
            else {
                await removeFile(`${path}/${entry.name}`);
            }
        }
    }

    /**
     * Asynchronously rename file at oldPath to the pathname provided as newPath.
     * In the case that newPath already exists, it will be overwritten. If there is
     * a directory at newPath, an error will be raised instead
     * @param oldPath
     * @param newPath
     * @returns returns a promise that resolves once the file has been renamed
     */
    static rename(oldPath: string, newPath:string): Promise<void> {
        return rename(oldPath, newPath);
    }

    /**
     * Asynchronous stat(2) - Get file status
     * @param path A path to a file. If a URL is provided, it must use the file:
     * @param options
     * @param options.bigint
     * @returns returns a promise that resolves with the file stats
     */
    static stat(path:string, options?: { bigint?: boolean }): Promise<{ size: number, blksize: number, blocks: number, atime: Date, ctime: Date, mtime: Date, birthtime: Date }> {
        return stat(path);
    }

    /**
     * Asynchronous fsync(2) - synchronize a file's in-core state with the underlying storage device.
     * @param fd A file descriptor
     * @returns returns a promise that resolves when all data is flushed
     */
    static async fsync(fd: number): Promise<void> {
        // noop
    }

    /**
     * Asynchronous fdatasync(2) - synchronize a file's in-core state with storage device.
     * @param fd A file descriptor
     * @returns returns a promise that resolves when all data is flushed
     */
    static async fdatasync(fd: number): Promise<void> {
        // noop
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
        const file = openFiles[fd];
        if (!file) {
            throw new Error('File not open');
        }
        if (alreadyOpen) {
            // Read file stat again
            file.stat = await readFileStat(file);
        }
        const start = typeof options === 'object' ? options.start : undefined;
        const position = typeof start === 'number' ? start : flag.includes('a') ? file.stat.size : 0;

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

let lastFd = 0;

type FileStat = { size: number, blksize: number, blocks: number, birthtime: Date, ctime: Date, mtime: Date, atime: Date };
type OpenFile = { db: IDBDatabase, path: string, position: number, stat: FileStat, cache: SimpleCache<number, ArrayBuffer>, uncommitted: { blocks: Map<number, ArrayBuffer>, stat: Partial<FileStat>, timeout?: ReturnType<typeof setTimeout> }, /** blocks that are being committed to the db */ committing: Map<number, ArrayBuffer>, /** read, write and truncate operations in progress */ pending: Set<Promise<unknown>> };
const openFiles: { [fd: number]: OpenFile } = {};

/**
 * Inserts or updates a key/key pair
 * @param store Object store to insert/update key/value pair into
 * @param key
 * @param value
 * @returns
 */
const set = (store: IDBObjectStore, key: any, value: any) => {
    return new Promise<void>((resolve, reject) => {
        const req = store.put(value, key);
        req.onsuccess = () => resolve();
        req.onerror = reject;
    });
};

/**
 * Deletes a key/value pair
 * @param store Object store to remove key/value pair from
 * @param key
 * @returns
 */
const remove = (store: IDBObjectStore, key: any) => {
    return new Promise((resolve, reject) => {
        const req = store.delete(key);
        req.onsuccess = resolve;
        req.onerror = reject;
    });
};

/**
 * Gets te value of a key
 * @param store Object store
 * @param key
 * @returns
 */
const get = <T>(store: IDBObjectStore, key: any): Promise<T> => {
    return new Promise((resolve, reject) => {
        const req = store.get(key);
        req.onsuccess = () => {
            resolve(req.result);
        };
        req.onerror = reject;
    });
};

const getDbName = (path: string) => {
    return 'file:' + path; //.replace(/^\.\//, '');
};

const openFile = async (path: string, flags:string) : Promise<number> => {
    return new Promise((resolve, reject) => {
        const dbName = getDbName(path);
        const request = indexedDB.open(dbName, 1);

        request.onupgradeneeded = async () => {
            // db created
            const db = request.result;

            // Create stat store
            // const store =
            db.createObjectStore('stat');
            // const now = new Date();
            // await writeFileStat(null, { birthtime: now, ctime: now, mtime: now, atime: now, size: 0, blocks: 0, blksize: 4096 }); // Use 4KB blocks

            // Create data store
            db.createObjectStore('data');
        };

        request.onsuccess = async () => {
            // db created / opened
            const db = request.result;
            // const tx = db.transaction('stat', 'readwrite');
            // const store = tx.objectStore('stat');

            const fd = ++lastFd;
            const cache = new SimpleCache<number, ArrayBuffer>({ cloneValues: false, maxEntries: MAX_CACHE_ENTRIES });
            const uncommitted = {
                blocks: new Map<number, ArrayBuffer>(),
                stat: {},
            };
            const file: OpenFile = openFiles[fd] = { db, path, position: 0, stat: null, cache, uncommitted, committing: new Map(), pending: new Set() };

            // Read file stat
            file.stat = await readFileStat(file);

            if (file.stat.birthtime === null) {
                // Create new file stats
                const now = new Date();
                await writeFileStat(file, { birthtime: now, ctime: now, mtime: now, atime: now, size: 0, blocks: 0, blksize: BLOCK_SIZE }, true); // Use 4KB blocks
            }
            else {
                // Update access time
                await writeFileStat(file, { atime: new Date() }, true);
                file.position = flags.includes('a') ? file.stat.size : 0; // If appending, set position to end of file
            }
            // await commitTransaction(tx);

            resolve(fd);
        };

        request.onerror = event => reject(event.target);
    });
};

const badFileDescriptor = () => {
    const err = new Error('File not open: bad file descriptor');
    (err as any).code = 'EBADF';
    return err;
};

/**
 * Runs a read, write or truncate operation on an open file, keeping track of it so closeFile can wait for it to finish.
 * (Node.js completes operations that are already in progress when a file is closed)
 */
const tracked = <T>(fd: number, operation: () => Promise<T>): Promise<T> => {
    const file = openFiles[fd];
    if (!file) { return Promise.reject(badFileDescriptor()); }
    const promise = operation();
    file.pending.add(promise);
    const done = () => { file.pending.delete(promise); };
    promise.then(done, done);
    return promise;
};

const closeFile = async (fd: number) => {
    const file = openFiles[fd];
    if (!file) { throw badFileDescriptor(); }
    // Remove from open files first, so new operations on fd fail. Then wait for pending operations to finish
    delete openFiles[fd];
    while (file.pending.size > 0) {
        await Promise.allSettled([...file.pending]);
    }
    if (USE_CACHE) {
        clearTimeout(file.uncommitted.timeout);
        await commitWrites(file);
    }
    DEBUG_MODE && console.warn(`${file.path} closing`);
    file.db.close();
};

const removeFile = async (path: string) => {
    // Delete db
    return new Promise<void>(async (resolve, reject) => {
        const dbName = getDbName(path);
        if (indexedDB.databases) {
            // indexedDB.databases() requires Safari 14+ (iOS / MacOS 14+), Chrome 71+ (-> Android 5+), Egde 79+, No Firefox support
            // indexedDB.deleteDatabase does not throw an error if database does not exist
            // We can emulate real fs behaviour, throwing ENOENT if the file does not exist
            const dbs = await indexedDB.databases();
            if (!dbs.find(db => db.name === dbName)) {
                const err = new Error('File not found');
                (err as any).code = 'ENOENT';
                return reject(err);
            }
        }
        const request = indexedDB.deleteDatabase(dbName);
        // The blocked event fires if connections are still open (or closing: db.close() waits for pending
        // transactions to finish). Deletion continues once they are closed, so wait for that to happen.
        let blockedTimeout: ReturnType<typeof setTimeout>;
        request.onblocked = () => {
            blockedTimeout = setTimeout(() => {
                const err = new Error(`Deletion of db "${dbName}" is blocked because it is still open`);
                (err as any).code = 'EBUSY';
                reject(err);
            }, REMOVE_BLOCKED_TIMEOUT);
        };
        request.onsuccess = () => { clearTimeout(blockedTimeout); resolve(); };
        request.onerror = event => { clearTimeout(blockedTimeout); reject(event.target); };
    });
};

const listDirEntries = async (path: string) => {
    const dbs = await indexedDB.databases?.() ?? [];
    const prefix = `file:${path.replace(/\/+$/, '')}/`;
    const entries:{ name: string, isFile(): boolean, isDirectory(): boolean }[] = [];
    dbs.forEach(db => {
        if (!db.name.startsWith(prefix)) { return; } // Skip
        const name = db.name.slice(prefix.length);
        if (name.includes('/')) {
            // add directory entry
            const dirName = name.slice(0, name.indexOf('/'));
            entries.find(e => e.name === dirName) || entries.push({ name: dirName, isFile: () => false, isDirectory: () => true });
        }
        else {
            // add file entry
            entries.push({ name, isFile: () => true, isDirectory: () => false });
        }
        return name;
    });
    return entries;
};

const lockBlocks = (file: OpenFile, from: number, to: number, shared: boolean): Promise<ThreadSafeLock2[]> => {
    // Lock the blocks we'll be reading/writing.
    // All lock requests must be queued synchronously (no await in between), so that overlapping
    // reads/writes are granted in the order they were issued, just like Node.js fs does in practice.
    // Requesting them one by one with await allows a later write to overtake an earlier one on some blocks.
    const requests: Array<Promise<ThreadSafeLock2>> = [];
    for (let i = from; i <= to; i++) {
        requests.push(ThreadSafe2.lock(`${file.db.name}-block${i}`, shared));
    }
    return Promise.all(requests);
};

/**
 * Writes to an open file
 * @param fd file descriptor
 * @param buffer buffer to write to the file
 * @param offset start byte of the buffer to read from, default is 0
 * @param length amount of bytes to write, default is buffer.byteLength-offset
 * @param position offset from the beginning of the file where this data should be written. If typeof position !== 'number', the data will be written at the current position
 * @returns returns a Promise that resolves with an object containing the amount of bytes written and reference to the used buffer source
 */
const writeOperation = async (fd: number, buffer: Buffer|TypedArray, offset:number, length:number, position:number|null): Promise<{ bytesWritten: number, buffer: Buffer|TypedArray }> => {
    const file = openFiles[fd];
    if (!file) { throw badFileDescriptor(); }
    const updatePosition = position === null || position === -1;
    if (updatePosition) {
        // Reserve the range synchronously, so concurrent writes without position don't overwrite each other
        position = file.position;
        file.position += length;
    }
    DEBUG_MODE && console.warn(`File ${file.db.name}: Writing ${length} bytes at position ${position}`);

    // What blocks are being written to?
    const start = getBlockAndOffset(file.stat.blksize, position);
    const end = getBlockAndOffset(file.stat.blksize, position + length);
    if (end.offset === 0) {
        end.block--;
        end.offset = file.stat.blksize;
    }

    // const blockLocks: Array<ThreadSafeLock2> = USE_CACHE
    //     ? await lockBlocks(file, start.block, end.block, false)
    //     : [];
    const blockLocks = await lockBlocks(file, start.block, end.block, false);

    // Create transaction
    // const tx = file.db.transaction(['data','stat'], 'readwrite');
    // const dataStore = tx.objectStore('data');

    // Fetch blocks and modify data
    const blocks = await loadBlocks(file, start.block, end.block, true);
    let bytesWritten = 0;
    for (let blockNr = start.block; blockNr <= end.block; blockNr++) {
        const block = new Uint8Array(blocks[blockNr]);
        const length = file.stat.blksize - (blockNr === start.block ? start.offset : 0) - (blockNr === end.block ? file.stat.blksize - end.offset : 0);
        const data = new Uint8Array(buffer.buffer, buffer.byteOffset + offset + bytesWritten, length);
        block.set(data, blockNr === start.block ? start.offset : 0);
        bytesWritten += length;
    }

    // Write data back to the db
    const sizeChanged = await writeBlocks(file, blocks);

    // Update file stats
    // const statStore = tx.objectStore('stat');
    const statUpdates: Partial<FileStat> = { mtime: new Date() };

    if (position + length > file.stat.size) {
        // Update stats
        statUpdates.blocks = end.block + 1;
        statUpdates.size = position + bytesWritten; //length;
        DEBUG_MODE && console.warn(`File ${file.db.name} size changed to ${file.stat.blocks} blocks, last block written to is ${end.block}`);
    }

    // Write new file stats
    await writeFileStat(file, statUpdates);

    // await commitTransaction(tx);

    // Release locks
    blockLocks.forEach(lock => lock.release());

    return { bytesWritten, buffer };
};

const commitTransaction = async (tx: IDBTransaction) => {
    const txCompleted = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = reject;
    });

    // Commit if available
    tx.commit?.();

    await txCompleted;
};

const truncateOperation = async (fd: number, len: number) => {
    const file = openFiles[fd];
    if (!file) { throw badFileDescriptor(); }

    file.stat = await readFileStat(file);

    if (file.stat.size === len) {
        // Filesize stays as it is
        return;
    }

    const { blksize } = file.stat;
    const lastBlock = (size: number) => size === 0 ? -1 : Math.floor((size - 1) / blksize);
    const statUpdates: Partial<FileStat> = { size: len, mtime: new Date() };

    if (file.stat.size < len) {
        // File grows. Lock and add missing blocks. Each block must get its own ArrayBuffer, because
        // blocks are cached and modified in place: sharing one empty buffer causes all new blocks to alias.
        // Existing blocks (eg written by a concurrent write beyond the current size) are kept as they are.
        const from = lastBlock(file.stat.size) + 1;
        const to = lastBlock(len);
        if (from <= to) {
            const blockLocks = await lockBlocks(file, from, to, false);
            try {
                const blocks = await loadBlocks(file, from, to, true);
                await writeBlocks(file, blocks);
            }
            finally {
                blockLocks.forEach(lock => lock.release());
            }
        }
        statUpdates.blocks = Math.max(file.stat.blocks, to + 1);
    }
    else {
        // File shrinks. Lock affected blocks, commit pending writes so all blocks are in the db,
        // then remove blocks beyond the new size and zero the tail of the new last block.
        const from = lastBlock(len) + 1; // first block to remove
        const partial = len % blksize !== 0 ? lastBlock(len) : -1; // block to zero partially
        const lockFrom = partial >= 0 ? partial : from;
        const lockTo = Math.max(lastBlock(file.stat.size), file.stat.blocks - 1, lockFrom);
        const blockLocks = await lockBlocks(file, lockFrom, lockTo, false);
        try {
            if (USE_CACHE) {
                await commitWrites(file);
                for (let nr = lockFrom; nr <= lockTo; nr++) {
                    file.cache.remove(nr);
                }
            }
            DEBUG_MODE && console.warn(`truncate: file shrinks, removing blocks ${from} to ${lockTo}`);

            const tx = file.db.transaction('data', 'readwrite');
            const store = tx.objectStore('data');
            if (partial >= 0) {
                const buffer = await get<ArrayBuffer>(store, partial);
                if (buffer) {
                    new Uint8Array(buffer, len % blksize).fill(0);
                    await set(store, partial, buffer);
                }
            }
            await new Promise<void>((resolve, reject) => {
                const req = store.delete(IDBKeyRange.lowerBound(from));
                req.onsuccess = () => resolve();
                req.onerror = reject;
            });
            await commitTransaction(tx);
            statUpdates.blocks = from;
        }
        finally {
            blockLocks.forEach(lock => lock.release());
        }
    }

    DEBUG_MODE && console.warn(`truncated file ${file.db.name} to ${len} bytes`);

    // Update stat
    await writeFileStat(file, statUpdates);
};

/**
 * Reads from an open file
 * @param fd file descriptor
 * @param buffer the buffer that the data will be written to
 * @param offset the offset in the buffer to start writing at
 * @param length an integer specifying the number of bytes to read
 * @param position specifying where to begin reading from in the file. If position is null, data will be read from the current file position, and the file position will be updated. If position is an integer, the file position will remain unchanged.
 * @returns returns a promise that resolves with the amount of bytes read and a reference to the buffer that was written to
 */
const readOperation = async (fd: number, buffer: Buffer|TypedArray, offset:number, length:number, position:number|null): Promise<{ bytesRead: number, buffer: Buffer|TypedArray}> => {
    const file = openFiles[fd];
    if (!file) { throw badFileDescriptor(); }
    const updatePosition = position === null || position === -1;
    if (updatePosition) {
        position = file.position;
    }

    // What blocks are being read from?
    const start = getBlockAndOffset(file.stat.blksize, position);
    const end = getBlockAndOffset(file.stat.blksize, position + length);
    if (end.offset === 0) {
        end.block--;
        end.offset = file.stat.blksize;
    }

    // const blockLocks: Array<ThreadSafeLock2> = USE_CACHE
    //     ? await lockBlocks(file, start.block, end.block, true)
    //     : [];

    const blockLocks = await lockBlocks(file, start.block, end.block, true);

    // Create transaction
    // const tx = file.db.transaction(['data','stat'], 'readonly');
    file.stat = await readFileStat(file); //, tx.objectStore('stat')
    // const store = tx.objectStore('data');

    // Fetch blocks
    const blocks = await loadBlocks(file, start.block, end.block, false);
    // await commitTransaction(tx);

    // Copy read data to buffer. Must be done before releasing the locks, because cached
    // blocks are shared ArrayBuffers that are modified in place by writes
    const maxBytes = Math.max(0, Math.min(length, file.stat.size - position));
    let bytesRead = 0;
    const target = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, maxBytes);
    for (let blockNr = start.block; blocks[blockNr] && blockNr <= end.block && bytesRead < maxBytes; blockNr++) {
        const blockLength = file.stat.blksize - (blockNr === start.block ? start.offset : 0) - (blockNr === end.block ? file.stat.blksize - end.offset : 0);
        const length = Math.min(blockLength, maxBytes - bytesRead);
        const data = new Uint8Array(blocks[blockNr], blockNr === start.block ? start.offset : 0, length);
        target.set(data, bytesRead);
        bytesRead += length;
    }

    // Release locks
    blockLocks.forEach(lock => lock.release());

    if (updatePosition) {
        file.position += bytesRead;
    }

    return { bytesRead, buffer };
};

const write = (fd: number, buffer: Buffer|TypedArray, offset: number, length: number, position: number|null) => tracked(fd, () => writeOperation(fd, buffer, offset, length, position));
const read = (fd: number, buffer: Buffer|TypedArray, offset: number, length: number, position: number|null) => tracked(fd, () => readOperation(fd, buffer, offset, length, position));
const truncate = (fd: number, len: number) => tracked(fd, () => truncateOperation(fd, len));

const getBlockAndOffset = (blockSize: number, position: number) => {
    const offset = position % blockSize;
    const block = (position - offset) / blockSize;
    return { block: block, offset };
};

const displayArrayBuffer = (buffer: ArrayBuffer) => {
    const len = Math.min(200, buffer.byteLength);
    const typedArray = new Uint8Array(buffer);
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
        arr[i] = typedArray[i];
    }
    return '[' + arr.join(',') + (len < buffer.byteLength ? ',..' : '') + ']';
};

const loadBlocks = async (file: OpenFile, start: number, end: number, addMissingBlocks = false) => {
    const blocks:{ [blockNr: number]: ArrayBuffer } = {};

    const lookupLocks = new Map<number, ThreadSafeLock2>();
    const releaseLookupLock = (blockNr: number) => {
        const lock = lookupLocks.get(blockNr);
        lock.release();
        lookupLocks.delete(blockNr);
    };
    if (USE_CACHE) {
        // Prevent multiple simultanious db lookups for uncached items later on
        for (let i = start; i <= end; i++) {
            const lock = await ThreadSafe2.lock(`${file.path}-lookup-${i}`, false);
            lookupLocks.set(i, lock);
        }
    }

    if (USE_CACHE) {
        const load = [];
        for (let i = start; i <= end; i++) {
            if (file.uncommitted.blocks.has(i)) {
                blocks[i] = file.uncommitted.blocks.get(i);
                releaseLookupLock(i);
                // console.warn(`${file.db.name} Got block ${i} from uncommitted:`, displayArrayBuffer(blocks[i]));
            }
            else if (file.committing.has(i)) {
                blocks[i] = file.committing.get(i);
                releaseLookupLock(i);
            }
            else if (file.cache.has(i)) {
                blocks[i] = file.cache.get(i);
                releaseLookupLock(i);
                // console.warn(`${file.db.name} Got block ${i} from cache:`, displayArrayBuffer(blocks[i]));
            }
            else {
                load.push(i);
            }
        }
        if (load.length === 0) {
            // Early exit! We've got all blocks from cache
            return blocks;
        }

        DEBUG_MODE && console.warn(`${file.path}: cache miss on blocks ${load.join(',')} of requested ${start}-${end}`);

        // Read non-cached blocks from db
        start = load[0];
        end = load.slice(-1)[0];
    }

    const tx = file.db.transaction('data', 'readonly');
    const store = tx.objectStore('data');

    // console.warn(`${file.db.name} Getting blocks ${start}-${end} from db`);
    await new Promise<{ [blockNr: number]: ArrayBuffer }>((resolve, reject) => {
        const cursorRequest = store.openCursor(IDBKeyRange.bound(start, end));
        cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) { return resolve(blocks); }
            blocks[cursor.key as number] = cursor.value as ArrayBuffer;
            if (USE_CACHE) {
                // console.warn(`(read) ${file.db.name} updating cache for block ${cursor.key}:`, displayArrayBuffer(cursor.value));
                file.cache.set(cursor.key as number, cursor.value as ArrayBuffer);
            }
            cursor.continue();
        };
        cursorRequest.onerror = event => reject(event.target);
    });
    // TODO: Fetch the missing blocks simulatiously with .get instead of cursor above?

    await commitTransaction(tx);

    if (addMissingBlocks) {
        for (let i = start; i <= end; i++) {
            if (!(i in blocks)) {
                // console.warn(`${file.db.name} Adding empty block ${i}`);
                blocks[i] = new ArrayBuffer(file.stat.blksize);
                if (USE_CACHE) { file.cache.set(i, blocks[i]); }
            }
        }
    }

    // Release remaining lookup locks
    lookupLocks.forEach(lock => lock.release());

    return blocks;
};

const scheduleCommit = (file: OpenFile) => {
    file.uncommitted.timeout && clearTimeout(file.uncommitted.timeout);
    if (file.uncommitted.blocks.size > MAX_UNCOMMITTED_BLOCKS) {
        // Commit NOW
        return commitWrites(file);
    }
    else {
        file.uncommitted.timeout = setTimeout(commitWrites, COMMIT_TIMEOUT, file);
    }
};

const commitWrites = async (file: OpenFile) => {
    // Commit blocks
    const lock = await ThreadSafe2.lock(file.db.name + '-commit');
    const totalBlocks = file.uncommitted.blocks.size;
    const blocks: { [blockNr: number]: ArrayBuffer } = {};
    file.uncommitted.blocks.forEach((block, nr) => {
        blocks[nr] = block;
        // Keep blocks available for reads until they have been written to the db
        file.committing.set(nr, block);
    });
    file.uncommitted.blocks.clear();

    try {
        const promises = [];
        // const tx = file.db.transaction(['data', 'stat'], 'readwrite');
        if (Object.keys(file.uncommitted.stat).length > 0) {
            DEBUG_MODE && console.warn(`${file.path}: committing stat`);
            // const store = tx.objectStore('stat');
            const p = writeFileStat(file, file.uncommitted.stat, true);
            promises.push(p);
            file.uncommitted.stat = {};
        }
        // const store = tx.objectStore('data');
        if (totalBlocks > 0) {
            DEBUG_MODE && console.warn(`${file.path}: committing ${totalBlocks} blocks`);
            const p = writeBlocks(file, blocks, true);
            promises.push(p);
            await Promise.all(promises);
        }
        // await commitTransaction(tx);
    }
    catch (err) {
        throw new Error(`CRITICAL: Failed to commit ${totalBlocks} blocks to ${file.db.name}: ${err.message}`);
    }
    finally {
        Object.keys(blocks).forEach(nr => {
            if (file.committing.get(+nr) === blocks[+nr]) { file.committing.delete(+nr); }
        });
        lock.release();
    }
};

/**
 *
 * @param file
 * @param store
 * @param blocks
 * @returns whether blocks were added and file metadata should be updated
 */
const writeBlocks = async (file: OpenFile, blocks: { [blockNr: number]: ArrayBuffer }, commit = false) => {
    const blockNrs = Object.keys(blocks).map(p => +p).sort((a, b) => a - b);
    if (blockNrs.length === 0) {
        debugger;
    }
    const start = blockNrs[0], end = blockNrs.slice(-1)[0];

    // console.warn(`${file.db.name} writing block(s) ${blockNrs.join(',')}`);
    if (USE_CACHE && !commit) {
        // update cache
        blockNrs.forEach(nr => {
            // Add to uncommitted data
            file.uncommitted.blocks.set(nr, blocks[nr]);

            // console.warn(`(write) ${file.db.name} updating cache for block ${nr}:`, displayArrayBuffer(blocks[nr]));
            if (file.cache.has(nr)) {
                // Update cache
                file.cache.set(nr, blocks[nr]);
            }
        });

        // commit later
        return scheduleCommit(file);
    }

    const tx = file.db.transaction('data', 'readwrite');
    const store = tx.objectStore('data');

    // // Update block ranges with cursor (DISABLED, .put on each block is faster)
    // const updateRange = async (start: number, end: number) => {
    //     // Update a range of blocks
    //     await new Promise<void>((resolve, reject) => {
    //         let pending = blockNrs.length;
    //         const handleSuccess = () => { if (--pending === 0) { resolve(); } };
    //         const cursorRequest = store.openCursor(IDBKeyRange.bound(start, end));
    //         cursorRequest.onsuccess = () => {
    //             // console.warn('(write) cursor.onsuccess');
    //             const cursor = cursorRequest.result;
    //             if (blockNrs.length === 0 || !cursor) { return resolve(); }
    //             const nr = cursor.key as number;
    //             const blockIndex = blockNrs.indexOf(nr);
    //             if (blockIndex >= 0) {
    //                 const data = blocks[nr];
    //                 // console.warn(`(write) ${file.db.name} updating db (cursor) for block ${nr}:`, displayArrayBuffer(blocks[nr]));
    //                 const req = cursor.update(data);
    //                 req.onsuccess = handleSuccess;
    //                 req.onerror = reject;
    //                 blockNrs.splice(blockIndex, 1);
    //             }
    //             cursor.continue();
    //         };
    //         cursorRequest.onerror = event => reject(event.target);
    //     });
    // };
    // const ranges = blockNrs.reduce((ranges, nr) => {
    //     if (nr > file.stat.blocks) { return ranges; }
    //     const lastRange = ranges.slice(-1)[0];
    //     if (!lastRange || lastRange.end + 1 !== nr) {
    //         ranges.push({ start: nr, end: nr });
    //     }
    //     else {
    //         lastRange.end = nr;
    //     }
    //     return ranges;
    // }, [] as Array<{ start: number, end: number }>);

    // for (let { start, end } of ranges) {
    //     await updateRange(start, end);
    // }

    // // Add new blocks if there were any left
    // const addBlocks = blockNrs.length > 0;
    // if (addBlocks) {
    //     const promises = blockNrs.map(nr => {
    //         // console.warn(`(write) ${file.db.name} updating db (set) for block ${nr}:`, displayArrayBuffer(blocks[nr]));
    //         set(store, nr, blocks[nr])
    //     });
    //     await Promise.all(promises);
    // }
    // return addBlocks;

    const addBlocks = file.stat.blocks <= end; // blockNrs.length > 0;
    // const promises = blockNrs.map(nr => {
    //     // console.warn(`(write) ${file.db.name} updating db (set) for block ${nr}:`, displayArrayBuffer(blocks[nr]));
    //     set(store, nr, blocks[nr]);
    // });
    // await Promise.all(promises);

    // await the last promise only
    await blockNrs.reduce((p, nr) => set(store, nr, blocks[nr]), Promise.resolve());

    await commitTransaction(tx);

    return addBlocks;
};

const exists = async (path: string) => {
    const dir = path.slice(0, path.lastIndexOf('/'));
    const fileName = path.slice(dir.length + 1);
    const entries = await listDirEntries(dir);
    return entries.find(e => e.name === fileName) && true;
};

const stat = async (path: string): Promise<{ size: number, blksize: number, blocks: number, atime: Date, ctime: Date, mtime: Date, birthtime: Date }> => {
    if (!(await exists(path))) {
        const err = new Error('File does not exist');
        (err as any).code = 'ENOENT';
        throw err;
    }
    const fd = await openFile(path, flags.read);
    const file = openFiles[fd];

    // const tx = file.db.transaction('stat', 'readonly');
    // const stat = await readFileStats(file, tx.objectStore('stat'));
    // await commitTransaction(tx);
    const stat = await readFileStat(file);

    await closeFile(fd);
    return stat;
};

const readFileStat = async (file: OpenFile) => {
    if (USE_CACHE && file.stat) {
        return file.stat;
    }
    const tx = file.db.transaction('stat', 'readonly');
    const store = tx.objectStore('stat');

    const stat:FileStat = { size: 0, blksize: 0, blocks: 0, birthtime: null, ctime: null, mtime: null, atime: null };
    const promises = (Object.keys(stat) as Array<keyof FileStat>).map(async key => {
        const val = await get(store, key);
        if (typeof val !== 'undefined') { (stat as any)[key] = val; }
    });
    await Promise.all(promises);

    await commitTransaction(tx);

    return stat;
};

const writeFileStat = async (file: OpenFile, stat: Partial<FileStat>, commit = false) => {
    const keys = Object.keys(stat) as Array<keyof FileStat>;
    file && keys.forEach(key => (file.stat as any)[key] = stat[key]);
    if (USE_CACHE && file && !commit) {
        keys.forEach(key => (file.uncommitted.stat as any)[key] = stat[key]);
        scheduleCommit(file);
    }

    const tx = file.db.transaction('stat', 'readwrite');
    const store = tx.objectStore('stat');

    const promises = keys.map(key => set(store, key, stat[key]));
    await Promise.all(promises);

    await commitTransaction(tx);
};

const rename = async (oldPath: string, newPath:string) => {
    // Commit pending writes of files opened in this context, data is copied from the db
    if (USE_CACHE) {
        const open = Object.values(openFiles).filter(file => file.path === oldPath);
        await Promise.all(open.map(file => commitWrites(file)));
    }

    // delete target db if it exists
    await removeFile(newPath).catch(err => {
        if (err.code != 'ENOENT') { throw err; }
    });

    // Open old db & new db
    const openDb = async (path: string, upgradeCallback?: (db: IDBDatabase) => void): Promise<IDBDatabase> => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const name = getDbName(path);
            const req = indexedDB.open(name, 1);
            if (upgradeCallback) {
                req.onupgradeneeded = () => upgradeCallback(req.result);
            }
            req.onsuccess = () => resolve(req.result);
            req.onblocked = event => reject(event.target);
            req.onerror = event => reject(event.target);
        });
        return db;
    };

    const oldDb = await openDb(oldPath);
    const newDb = await openDb(newPath, db => {
        // Upgrade callback: Create empty stores
        db.createObjectStore('stat');
        db.createObjectStore('data');
    });

    // Copy data from old to new
    const copyStore = async (name: string) => {
        await new Promise<void>((resolve, reject) => {
            const readTx = oldDb.transaction(name, 'readonly');
            const req = readTx.objectStore(name).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) {
                    return resolve();
                }

                const writeTx = newDb.transaction(name, 'readwrite');
                DEBUG_MODE && console.warn(`Copying key ${cursor.key} in store ${name}`);
                let value = cursor.value;
                if (name === 'stat' && cursor.key === 'ctime') {
                    value = new Date(); // birthtime and ctime will now have different values
                }
                const writeReq = writeTx.objectStore(name).add(value, cursor.key);
                writeReq.onsuccess = async () => {
                    commitTransaction(writeTx);
                };
                writeReq.onerror = event => reject(event.target);
                cursor.continue();
            };
        });
    };

    await copyStore('data');
    await copyStore('stat');

    // Close databases
    oldDb.close();
    newDb.close();

    // Delete old db
    await removeFile(oldPath);
};

(window as any).pfs = pfs;
