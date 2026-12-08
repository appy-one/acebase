/**
 * File system for the legacy browser build (browser.js): there is none, so binary storage and indexes are not available.
 * Other browser builds (browser.binary.js, bundlers) use the IndexedDB based file system in ./indexeddb.ts instead.
 */
export abstract class pfs {
    static get hasFileSystem() { return false; }
    static get fs(): null { return null; }
}
