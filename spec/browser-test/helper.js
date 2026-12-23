/**
 * Minimal test helper for browser test pages. Results are reported to the test runner (index.js).
 * Usage: runTest(async ({ ok, info }) => { ok(1 + 1 === 2, 'math works'); });
 */
(function () {
    const log = [];
    let reported = false;
    const report = () => {
        if (reported) { return; }
        reported = true;
        return fetch('/result', { method: 'POST', body: JSON.stringify({ log }) });
    };
    const ok = (condition, message) => { log.push(`${condition ? 'PASS' : 'FAIL'} ${message}`); return condition; };
    const info = (message) => { log.push(`INFO ${message}`); };

    window.addEventListener('error', event => {
        log.push(`ERROR uncaught: ${event.message}`);
        report();
    });
    window.addEventListener('unhandledrejection', event => {
        log.push(`ERROR unhandled rejection: ${event.reason?.stack ?? event.reason}`);
        report();
    });

    window.runTest = async (test) => {
        try {
            await test({ ok, info });
        }
        catch (err) {
            log.push(`ERROR ${err?.stack ?? err}`);
        }
        await report();
    };
})();
