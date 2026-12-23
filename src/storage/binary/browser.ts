const notIncluded = () => new Error('AceBase binary storage is not included in the legacy browser build (browser.js), use browser.binary.js (or browser.binary.min.js) instead');

/**
 * Not included in the legacy browser build (browser.js), use the browser.binary.js build
 */
export class AceBaseStorageSettings {
    constructor() { throw notIncluded(); }
}
/**
 * Not included in the legacy browser build (browser.js), use the browser.binary.js build
 */
export class AceBaseStorage {
    constructor() { throw notIncluded(); }
}
