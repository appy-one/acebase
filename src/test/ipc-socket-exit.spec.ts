import { execFile } from 'child_process';
import { rm } from 'fs/promises';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { ID } from '..';
import { TEMP_DB_PATH } from './tempdb';

describe('Socket IPC', () => {

    it('does not let the process exit while waiting for the IPC service', async () => {
        // Run in a separate process: the jasmine process itself keeps the event loop alive
        const dbname = 'test-' + ID.generate();
        const script = `
            import { AceBase } from ${JSON.stringify(pathToFileURL(join(__dirname, '..', 'index.js')).href)};
            const db = new AceBase(${JSON.stringify(dbname)}, { storage: { path: ${JSON.stringify(TEMP_DB_PATH)}, ipc: 'socket' }, logLevel: 'error' });
            await db.ready();
            await db.ref('test').set({ text: 'written' });
            const snap = await db.ref('test').get();
            console.log('value: ' + snap.val().text);
            await db.close();
            console.log('closed');
        `;
        try {
            const output = await new Promise<string>((resolve, reject) => {
                execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 30000 }, (err, stdout) => err ? reject(err) : resolve(stdout));
            });
            expect(output).toContain('value: written');
            expect(output).toContain('closed');
        }
        finally {
            await rm(join(TEMP_DB_PATH, `${dbname}.acebase`), { recursive: true, force: true });
        }
    }, 40000);
});
