import { ID, Transport } from 'acebase-core';
import { AceBaseIPCPeer, IHelloMessage, IMessage } from './ipc';
import { Storage } from '../storage';
import { NotSupported } from '../not-supported';

type MessageEventCallback = (event: MessageEvent) => any;

interface IMasterMessage extends IMessage {
    type: 'master';
    data: {
        /** Time the sender became master, used to ignore delayed announcements of previous masters */
        term: number;
    };
}

/**
 * Browser tabs IPC. Database changes and events will be synchronized automatically.
 * Locking of resources is done by a single master tab (or worker). If the Web Locks API is available, the master is
 * the context that holds the "acebase:<dbname>" lock: if it is closed (or crashes), the next context in line gets the lock
 * and becomes the new master. Without Web Locks API, the peer with the lowest id is elected as master.
 */
export class IPCPeer extends AceBaseIPCPeer {

    private channel: BroadcastChannel;
    private useWebLocks = typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function';
    /** Term of the current master */
    private masterTerm = 0;
    private releaseMasterLock: () => void;
    private masterIsKnown = false;
    /** Set once the exit event was emitted: the storage is closing, messages are ignored from then on */
    private exited = false;

    constructor(storage: Storage) {
        super(storage, ID.generate());

        this.ipcType = 'browser.bcc';

        if (this.useWebLocks) {
            // Master is determined by the Web Lock: another tab takes over when the master exits
            this.masterCanBeReplaced = true;
            // Wait until we know who the master is
            let resolveMasterKnown: () => void;
            this.masterKnown = new Promise(resolve => resolveMasterKnown = resolve);
            this.once('master-known', () => resolveMasterKnown());
        }
        else {
            this.masterPeerId = this.id; // We don't know who the master is yet...
        }

        // Registered before the storage's exit handler (that closes the database), so we stop handling requests first.
        // Pending requests of other peers are then retried with the next master
        this.once('exit', () => { this.exited = true; });

        // Setup process exit handler
        // Monitor onbeforeunload event to say goodbye when the window is closed
        addEventListener('beforeunload', () => {
            this.exit();
        });

        // Create BroadcastChannel to allow multi-tab communication
        // This allows other tabs to make changes to the database, notifying us of those changes.
        if (typeof BroadcastChannel !== 'undefined') {
            this.channel = new BroadcastChannel(`acebase:${storage.name}`);
        }
        else if (typeof localStorage !== 'undefined') {
            // Use localStorage as polyfill for Safari & iOS WebKit
            const listeners:MessageEventCallback[] = [null]; // first callback reserved for onmessage handler
            const notImplemented = () => { throw new Error('Not implemented'); };
            this.channel = {
                name: `acebase:${storage.name}`,
                postMessage: (message: any) => {
                    const messageId = ID.generate(),
                        key = `acebase:${storage.name}:${this.id}:${messageId}`,
                        payload = JSON.stringify(Transport.serialize(message));

                    // Store message, triggers 'storage' event in other tabs
                    localStorage.setItem(key, payload);

                    // Remove after 10ms
                    setTimeout(() => localStorage.removeItem(key), 10);
                },
                set onmessage(handler: MessageEventCallback) { listeners[0] = handler; },
                set onmessageerror(handler: MessageEventCallback) { notImplemented(); },
                close() { notImplemented(); },
                addEventListener(event: 'message', callback: MessageEventCallback) {
                    if (event !== 'message') { notImplemented(); }
                    listeners.push(callback);
                },
                removeEventListener(event: 'message', callback: MessageEventCallback) {
                    const i = listeners.indexOf(callback);
                    i >= 1 && listeners.splice(i, 1);
                },
                dispatchEvent(event: MessageEvent) {
                    listeners.forEach(callback => {
                        try {
                            callback && callback(event);
                        }
                        catch(err) {
                            console.error(err);
                        }
                    });
                    return true;
                },
            } as BroadcastChannel;

            // Listen for storage events to intercept possible messages
            addEventListener('storage', event => {
                const [ acebase, dbname, peerId, messageId ] = event.key.split(':');
                if (acebase !== 'acebase' || dbname !== storage.name || peerId === this.id || event.newValue === null) {
                    return;
                }
                const message = Transport.deserialize(JSON.parse(event.newValue));
                this.channel.dispatchEvent({ data: message } as MessageEvent);
            });
        }
        else {
            // No localStorage either, this is probably an old browser running in a webworker
            this.logger.warn(`[BroadcastChannel] not supported`);
            this.sendMessage = () => { /* No OP */};
            // We can't communicate with other contexts, so we're on our own
            this.useWebLocks = false;
            this.masterPeerId = this.id;
            this.emitOnce('master-known');
            return;
        }

        // Monitor incoming messages
        this.channel.addEventListener('message', async event => {
            const message:IMessage = event.data;

            if (message.to && message.to !== this.id) {
                // Message is for somebody else. Ignore
                return;
            }
            if (this.exited && this.masterCanBeReplaced) {
                return;
            }

            this.logger.trace(`[BroadcastChannel] received: `, message);

            if (this.useWebLocks) {
                if (message.type === 'master') {
                    const { term } = (message as IMasterMessage).data;
                    if (this.isMaster || term <= this.masterTerm) {
                        // We hold the master lock, or this is a delayed announcement of a previous master
                        return;
                    }
                    this.setMaster(message.from, term);
                    return;
                }
                await this.handleMessage(message);
                if (message.type === 'hello' && message.to !== this.id && this.isMaster) {
                    // Let the new peer know we are the master
                    this.announceMaster(message.from);
                }
                return;
            }

            if (message.type === 'hello' && message.from < this.masterPeerId) {
                // This peer was created before other peer we thought was the master
                this.masterPeerId = message.from;
                this.logger.info(`[BroadcastChannel] Tab ${this.masterPeerId} is the master.`);
            }
            else if (message.type === 'bye' && message.from === this.masterPeerId) {
                // The master tab is leaving
                this.logger.info(`[BroadcastChannel] Master tab ${this.masterPeerId} is leaving`);

                // Elect new master
                const allPeerIds = this.peers.map(peer => peer.id).concat(this.id).filter(id => id !== this.masterPeerId); // All peers, including us, excluding the leaving master peer
                const newMasterId = allPeerIds.sort()[0];
                this.logger.info(`[BroadcastChannel] ${newMasterId === this.id ? 'We are' : `tab ${newMasterId} is`} the new master.`);
                await this.handleMessage(message); // Remove the leaving peer first
                await this.changeMaster(newMasterId);
                return;
            }

            return this.handleMessage(message);
        });

        // // Schedule periodic "pulse" to let others know we're still around
        // setInterval(() => {
        //     sendMessage(<IPulseMessage>{ from: tabId, type: 'pulse' });
        // }, 30000);

        // Send hello to other peers
        const helloMsg:IHelloMessage = { type: 'hello', from: this.id, data: undefined };
        this.sendMessage(helloMsg);

        if (this.useWebLocks) {
            // Request the master lock. It is granted right away if there is no master, otherwise once the current master
            // (and other contexts queued before us) closed. It's held until we exit, or the context is closed.
            navigator.locks.request(`acebase:${storage.name}`, () => {
                const held = new Promise<void>(resolve => this.releaseMasterLock = resolve);
                if (this._exiting) {
                    this.releaseMasterLock();
                    return held;
                }
                const term = Math.max(Date.now(), this.masterTerm + 1);
                this.setMaster(this.id, term);
                this.announceMaster();
                return held;
            }).catch(err => {
                this.logger.error('Could not request IPC master lock:', err);
            });
        }
    }

    private setMaster(peerId: string, term: number) {
        this.masterTerm = term;
        this.changeMaster(peerId).catch(err => {
            this.logger.error('Error changing IPC master:', err);
        });
        if (!this.masterIsKnown) {
            // Only once: emitOnce throws if called again. (In the master lock callback, that would release the lock right away)
            this.masterIsKnown = true;
            this.emitOnce('master-known');
        }
    }

    private announceMaster(to?: string) {
        const message: IMasterMessage = { type: 'master', from: this.id, to, data: { term: this.masterTerm } };
        this.sendMessage(message);
    }

    public async exit(code = 0) {
        await super.exit(code);
        // Let the next context in line become the master
        this.releaseMasterLock?.();
    }

    sendMessage(message: IMessage) {
        this.logger.trace(`[BroadcastChannel] sending: `, message);
        this.channel.postMessage(message);
    }

}

/**
 * Not supported in browser context
 */
export {
    NotSupported as RemoteIPCPeer,
    NotSupported as IPCSocketPeer,
    NotSupported as NetIPCServer,
};
