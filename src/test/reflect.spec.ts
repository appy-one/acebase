import { AceBase } from '..';
import { LocalStorageLike } from '../storage/custom/local-storage/interface';

/** In-memory localStorage replacement, so the custom storage can be used in Node */
class MemoryLocalStorage implements LocalStorageLike {
    private items = new Map<string, string>();
    get length() { return this.items.size; }
    getItem(key: string) { return this.items.has(key) ? this.items.get(key) : null; }
    setItem(key: string, value: string) { this.items.set(key, value); }
    removeItem(key: string) { this.items.delete(key); }
    key(index: number) { return [...this.items.keys()][index] ?? null; }
}

describe('reflect', () => {
    let db: AceBase;

    beforeAll(async () => {
        // The custom storage has no record addresses (address is null for inline values), unlike the binary storage
        db = AceBase.WithLocalStorage('reflect-test', { provider: new MemoryLocalStorage(), logLevel: 'error' });
        await db.ready();
        await db.ref('node').set({ inline: 1, dedicated: { text: 'x'.repeat(100) } });
    });

    afterAll(async () => {
        await db.close();
    });

    it('lists children of storage without record addresses', async () => {
        const result = await db.ref('node').reflect('children', {});
        const list = result.list.map(child => ({ key: child.key, type: child.type, address: child.address }));
        expect(list).toEqual(jasmine.arrayWithExactContents([
            { key: 'inline', type: 'number', address: undefined },
            { key: 'dedicated', type: 'object', address: undefined },
        ]));
    });

    it('gets info of an inline node in storage without record addresses', async () => {
        const info = await db.ref('node/inline').reflect('info', {});
        expect(info.exists).toBeTrue();
        expect(info.value).toBe(1);
        expect(info.address).toBeUndefined();
    });
});
