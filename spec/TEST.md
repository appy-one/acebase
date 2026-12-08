## How to use tests

To run all unit tests, from the root of the project:
* `npm run test`
* or: `npx jasmine`

To run a specific unit test:
* `npx jasmine ./dist/cjs/some.spec.js`
* or: `npx jasmine ./dist/cjs/test/some.spec.js --filter="[spec filter]"`

To DEBUG unit tests in VSCode:
* -> open a JavaScript Debug Terminal
* `npx jasmine`
* or: `npx jasmine ./dist/cjs/some.spec.js`
* or: `npx jasmine ./dist/cjs/test/some.spec.js --filter="[spec filter]"`

## CommonJS and ESM

Because AceBase now exports both CommonJS and ESM modules, all code must be tested twice too. 
Because Jasmine uses CommonJS, we have to jump through some hoops to test the ESM modules build.
* `npm run test:esm`
* or: `node ./spec/esm-test ./dist/esm/some.spec.js`
* or" `node ./spec/esm-test ./dist/esm/some.spec.js --filter="[spec filter]"`

## Browser

The browser tests run AceBase in headless Chrome: the browser build that includes the binary storage engine, indexes and the IndexedDB based file system (`dist/browser.binary.js`, file system in `src/promise-fs/indexeddb.ts`), and the legacy build without those (`dist/browser.js`, see the `legacy-build` page). Run `npm run build` first.
* `npm run test:browser`
* or, to run specific test pages: `node ./spec/browser-test pfs database`

Test pages are in `spec/browser-test/pages`, each page runs in a fresh Chrome profile so IndexedDB starts empty. Chrome is found automatically on macOS, Linux and Windows; set the `CHROME_PATH` environment variable to use a different Chrome or Chromium executable.

To watch a page run in a visible browser window, add `--headed`: `node ./spec/browser-test --headed pfs`

## Contribute by creating tests

More tests are always better. Seen code that needs testing? Please write your test and submit a PR!
