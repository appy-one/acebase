/**
 * Runs the browser tests in headless Chrome.
 *
 * Usage (run `npm run build` first, tests use the built dist/browser.js and dist/browser.binary.js bundles):
 *   npm run test:browser
 *   node spec/browser-test [page ...]     eg: node spec/browser-test pfs
 *   node spec/browser-test --headed pfs   show the browser window (it closes when the page is done)
 *
 * Set CHROME_PATH to use a specific Chrome/Chromium executable.
 *
 * Each page in ./pages is opened in a fresh Chrome profile (so IndexedDB starts empty),
 * and reports its results back to the local server by POSTing to /result.
 * Files in ./frames are served at /frames/..., for pages that load them in iframes (eg to simulate multiple tabs).
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const pagesDir = path.join(__dirname, 'pages');
const framesDir = path.join(__dirname, 'frames');
const PAGE_TIMEOUT = 5 * 60 * 1000;

function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    const found = candidates.find(p => p && fs.existsSync(p));
    if (!found) {
        throw new Error('Chrome not found. Set the CHROME_PATH environment variable to a Chrome or Chromium executable');
    }
    return found;
}

function buildPfsBundle(tmpDir) {
    // Separate bundle of the browser pfs implementation, so it can be tested directly
    const entry = path.join(root, 'dist/cjs/promise-fs/indexeddb.js');
    const output = path.join(tmpDir, 'pfs.js');
    const browserify = path.join(root, 'node_modules/.bin/browserify');
    execFileSync(browserify, [entry, '--standalone', 'pfsmod', '--insert-global-vars', 'global,process', '-o', output], { stdio: 'inherit', shell: process.platform === 'win32' });
    return output;
}

function startServer(files) {
    let resultHandler = null;
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/result') {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                res.end('ok');
                resultHandler?.(JSON.parse(body));
            });
            return;
        }
        const file = files[req.url.split('?')[0]];
        if (!file) {
            res.statusCode = 404;
            return res.end();
        }
        res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        fs.createReadStream(file).pipe(res);
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({
                port: server.address().port,
                onResult(handler) { resultHandler = handler; },
                close() { server.close(); },
            });
        });
    });
}

async function runPage(chrome, server, page, tmpDir, headed) {
    const profileDir = fs.mkdtempSync(path.join(tmpDir, `profile-${page}-`));
    const url = `http://127.0.0.1:${server.port}/${page}.html`;
    const proc = spawn(chrome, [
        ...(headed ? [] : ['--headless=new']),
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        url,
    ], { stdio: 'ignore' });
    const exited = new Promise(resolve => proc.once('exit', resolve));

    const started = Date.now();
    const result = await new Promise(resolve => {
        const timeout = setTimeout(() => resolve({ log: [`FAIL timed out after ${PAGE_TIMEOUT / 1000}s`] }), PAGE_TIMEOUT);
        server.onResult(result => {
            clearTimeout(timeout);
            resolve(result);
        });
        proc.once('error', err => {
            clearTimeout(timeout);
            resolve({ log: [`FAIL could not start Chrome: ${err.message}`] });
        });
    });
    proc.kill();
    await exited;
    return { ...result, duration: Date.now() - started };
}

async function main() {
    const allPages = fs.readdirSync(pagesDir).filter(f => f.endsWith('.html')).map(f => f.slice(0, -5)).sort();
    const args = process.argv.slice(2);
    const headed = args.includes('--headed');
    const requested = args.filter(arg => !arg.startsWith('--'));
    const unknown = requested.filter(p => !allPages.includes(p));
    if (unknown.length > 0) {
        throw new Error(`Unknown test page(s): ${unknown.join(', ')}. Available: ${allPages.join(', ')}`);
    }
    const pages = requested.length > 0 ? requested : allPages;

    const bundles = ['dist/browser.js', 'dist/browser.binary.js'].map(file => path.join(root, file));
    const missing = bundles.filter(file => !fs.existsSync(file));
    if (missing.length > 0) {
        throw new Error(`${missing.map(file => path.relative(root, file)).join(', ')} not found, run "npm run build" first`);
    }
    const chrome = findChrome();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acebase-browser-test-'));

    const files = {
        '/acebase.legacy.js': bundles[0], // legacy build, without binary storage
        '/acebase.binary.js': bundles[1], // build with binary storage, indexes and the IndexedDB file system
        '/pfs.js': buildPfsBundle(tmpDir),
        '/helper.js': path.join(__dirname, 'helper.js'),
    };
    allPages.forEach(page => files[`/${page}.html`] = path.join(pagesDir, `${page}.html`));
    fs.readdirSync(framesDir).forEach(file => files[`/frames/${file}`] = path.join(framesDir, file));
    const server = await startServer(files);

    let failures = 0;
    try {
        for (const page of pages) {
            console.log(`\n${page}`);
            const { log, duration } = await runPage(chrome, server, page, tmpDir, headed);
            for (const line of log) {
                const failed = !line.startsWith('PASS') && !line.startsWith('INFO');
                if (failed) { failures++; }
                console.log(`  ${line}`);
            }
            if (!log.some(line => line.startsWith('PASS'))) {
                failures++;
                console.log('  FAIL no passed checks reported');
            }
            console.log(`  (${(duration / 1000).toFixed(1)}s)`);
        }
    }
    finally {
        server.close();
        try {
            // Chrome helper processes may still be writing to the profile dirs for a moment after Chrome exited
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
        }
        catch (err) {
            console.warn(`Could not remove temporary dir ${tmpDir}: ${err.message}`);
        }
    }

    console.log(failures === 0 ? `\nAll ${pages.length} browser test page(s) passed` : `\n${failures} failure(s)`);
    process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
