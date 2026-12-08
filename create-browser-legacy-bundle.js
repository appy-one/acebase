/**
 * Creates dist/browser.js: the legacy browser build, without binary storage, indexes and the IndexedDB based file system
 * (those are in dist/browser.binary.js). It uses the "browser-legacy" module mappings in dist/cjs/package.json instead
 * of the "browser" ones (packages without a "browser-legacy" field, such as acebase-core, still use their "browser" field).
 * The browserify CLI can't do this: its --browser-field option only takes a boolean.
 */
const browserify = require('browserify');
const fs = require('fs');
const path = require('path');
const { vars } = require('insert-module-globals');

// Same as the CLI's --insert-global-vars global,process: don't insert other globals (eg Buffer)
const insertGlobalVars = {};
Object.keys(vars).filter(name => !['global', 'process'].includes(name)).forEach(name => insertGlobalVars[name] = undefined);

const output = path.join(__dirname, 'dist/browser.js');
browserify(path.join(__dirname, 'dist/cjs/browser.js'), {
    standalone: 'acebase',
    browserField: 'browser-legacy',
    insertGlobalVars,
})
    .ignore('buffer')
    .ignore('rxjs')
    .bundle()
    .on('error', err => {
        console.error(err.message);
        process.exitCode = 1;
    })
    .pipe(fs.createWriteStream(output));
