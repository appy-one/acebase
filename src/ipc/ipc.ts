import { ID, LoggerPlugin, SimpleEventEmitter } from 'acebase-core';
import { NodeLocker, NodeLock, LOCK_STATE } from '../node-lock';
import { Storage } from '../storage';

export class AceBaseIPCPeerExitingError extends Error {
    constructor(message: string) { super(`Exiting: ${message}`); }
}

/**
 * Pending requests to the IPC master are rejected with this error if the master changed before it replied.
 * The requesting code then retries the request with the new master.
 */
export class MasterChangedError extends Error {
    constructor() { super('IPC master changed'); }
}

/** Max time a new master waits for other peers to re-acquire their locks before granting new locks */
const MASTER_RECOVERY_TIMEOUT = 2000;

type InternalLockInfo = { tid: string, granted: boolean, request: ILockRequestData, lock?: IAceBaseIPCLock };

/**
 * Base class for Inter Process Communication, enables vertical scaling: using more CPU's on the same machine to share workload.
 * These processes will have to communicate with eachother because they are reading and writing to the same database file
 */
export abstract class AceBaseIPCPeer extends SimpleEventEmitter {
    protected masterPeerId: string;
    protected ipcType = 'ipc';
    public get isMaster() { return this.masterPeerId === this.id; }

    protected ourSubscriptions: Array<{ path: string, event: AceBaseEventType, callback: AceBaseSubscribeCallback }> = [];
    protected remoteSubscriptions: Array<{ for?: string, path: string, event: AceBaseEventType, callback: AceBaseSubscribeCallback }> = [];
    protected peers: Array<{ id: string, lastSeen: number }> = [];

    private _nodeLocker: NodeLocker;

    /**
     * Whether another peer takes over the master role when the master exits (browser tabs). If so, an exiting master
     * does not deny lock requests for new transactions, but leaves them unanswered: they are retried with the new master.
     */
    protected masterCanBeReplaced = false;

    /** Resolves once it is known which peer is the master. IPC implementations that need to determine this first can replace it */
    protected masterKnown = Promise.resolve();

    /**
     * Set while a new master waits for other peers to re-acquire the locks they got from the previous master.
     * New locks are not granted until all known peers acknowledged the new master, or the recovery timed out.
     */
    private recovery: { peers: Set<string>, done: Promise<void>, finish: () => void } | null = null;

    /**
     * Waits until it is known which peer is the master
     */
    public waitForMaster() {
        return this.masterKnown;
    }

    public logger: LoggerPlugin;

    constructor(protected storage: Storage, protected id: string, public dbname: string = storage.name) {
        super();
        this._nodeLocker = new NodeLocker(storage.logger, storage.settings.lockTimeout);
        this.logger = storage.logger;

        // Setup db event listeners
        storage.on('subscribe', (subscription: { path: string, event: string, callback: AceBaseSubscribeCallback }) => {
            // Subscription was added to db

            // this.logger.trace(`database subscription being added on peer ${this.id}`);

            const remoteSubscription = this.remoteSubscriptions.find(sub => sub.callback === subscription.callback);
            if (remoteSubscription) {
                // Send ack
                // return sendMessage({ type: 'subscribe_ack', from: tabId, to: remoteSubscription.for, data: { path: subscription.path, event: subscription.event } });
                return;
            }

            const othersAlreadyNotifying = this.ourSubscriptions.some(sub => sub.event === subscription.event && sub.path === subscription.path);

            // Add subscription
            this.ourSubscriptions.push(subscription);

            if (othersAlreadyNotifying) {
                // Same subscription as other previously added. Others already know we want to be notified
                return;
            }

            // Request other tabs to keep us updated of this event
            const message:ISubscribeMessage = { type: 'subscribe', from: this.id, data: { path: subscription.path, event: subscription.event } };
            this.sendMessage(message);
        });

        storage.on('unsubscribe', (subscription: { path: string, event?: string, callback?: AceBaseSubscribeCallback }) => {
            // Subscription was removed from db

            const remoteSubscription = this.remoteSubscriptions.find(sub => sub.callback === subscription.callback);
            if (remoteSubscription) {
                // Remove
                this.remoteSubscriptions.splice(this.remoteSubscriptions.indexOf(remoteSubscription), 1);
                // Send ack
                // return sendMessage({ type: 'unsubscribe_ack', from: tabId, to: remoteSubscription.for, data: { path: subscription.path, event: subscription.event } });
                return;
            }

            this.ourSubscriptions
                .filter(sub => sub.path === subscription.path && (!subscription.event || sub.event === subscription.event) && (!subscription.callback || sub.callback === subscription.callback))
                .forEach(sub => {
                // Remove from our subscriptions
                    this.ourSubscriptions.splice(this.ourSubscriptions.indexOf(sub), 1);

                    // Request other tabs to stop notifying
                    const message:IUnsubscribeMessage = { type: 'unsubscribe', from: this.id, data: { path: sub.path, event: sub.event } };
                    this.sendMessage(message);
                });
        });
    }

    protected _exiting = false;
    /**
     * Requests the peer to shut down. Resolves once its locks are cleared and 'exit' event has been emitted.
     * Has to be overridden by the IPC implementation to perform custom shutdown tasks
     * @param code optional exit code (eg one provided by SIGINT event)
     */
    public async exit(code = 0) {
        if (this._exiting) {
            // Already exiting...
            return this.once('exit');
        }
        this._exiting = true;
        this.logger.warn(`Received ${this.isMaster ? 'master' : 'worker ' + this.id} process exit request`);

        if (this._locks.length > 0) {
            this.logger.warn(`Waiting for ${this.isMaster ? 'master' : 'worker'} ${this.id} locks to clear`);
            await this.once('locks-cleared');
        }

        // Send "bye"
        this.sayGoodbye(this.id);

        this.logger.warn(`${this.isMaster ? 'Master' : 'Worker ' + this.id} will now exit`);
        this.emitOnce('exit', code);
    }

    protected sayGoodbye(forPeerId: string) {
        // Send "bye" message on their behalf
        const bye: IByeMessage = { type: 'bye', from: forPeerId, data: undefined };
        this.sendMessage(bye);
    }

    protected addPeer(id: string, sendReply = true) {
        if (this._exiting) { return; }
        const peer = this.peers.find(w => w.id === id);
        if (!peer) {
            this.peers.push({ id, lastSeen: Date.now() });
        }

        if (sendReply) {
            // Send hello back to sender
            const helloMessage:IHelloMessage = { type: 'hello', from: this.id, to: id, data: undefined };
            this.sendMessage(helloMessage);

            // Send our active subscriptions through
            this.ourSubscriptions.forEach(sub => {
                // Request to keep us updated
                const message:ISubscribeMessage = { type: 'subscribe', from: this.id, to: id, data: { path: sub.path, event: sub.event } };
                this.sendMessage(message);
            });
        }
    }

    protected removePeer(id: string, ignoreUnknown = false) {
        if (this._exiting) { return; }
        const peer = this.peers.find(peer => peer.id === id);
        if (!peer) {
            if (!ignoreUnknown) {
                throw new Error(`We are supposed to know this peer!`);
            }
            return;
        }
        this.peers.splice(this.peers.indexOf(peer), 1);
        this.acknowledgeMaster(id); // A leaving peer won't re-acquire locks

        // Remove their subscriptions
        const subscriptions = this.remoteSubscriptions.filter(sub => sub.for === id);
        subscriptions.forEach(sub => {
            // Remove & stop their subscription
            this.remoteSubscriptions.splice(this.remoteSubscriptions.indexOf(sub), 1);
            this.storage.subscriptions.remove(sub.path, sub.event, sub.callback);
        });
    }

    protected addRemoteSubscription(peerId: string, details:ISubscriptionData) {
        if (this._exiting) { return; }
        // this.logger.debug(`remote subscription being added`);

        if (this.remoteSubscriptions.some(sub => sub.for === peerId && sub.event === details.event && sub.path === details.path)) {
            // We're already serving this event for the other peer. Ignore
            return;
        }

        // Add remote subscription
        const subscribeCallback = (err: Error, path: string, val: any, previous: any, context: any) => {
            // db triggered an event, send notification to remote subscriber
            const eventMessage: IEventMessage = {
                type: 'event',
                from: this.id,
                to: peerId,
                path: details.path,
                event: details.event,
                data: {
                    path,
                    val,
                    previous,
                    context,
                },
            };
            this.sendMessage(eventMessage);
        };
        this.remoteSubscriptions.push({ for: peerId, event: details.event, path: details.path, callback: subscribeCallback });
        this.storage.subscriptions.add(details.path, details.event, subscribeCallback);
    }

    protected cancelRemoteSubscription(peerId: string, details:ISubscriptionData) {
        // Other tab requests to remove previously subscribed event
        const sub = this.remoteSubscriptions.find(sub => sub.for === peerId && sub.event === details.event && sub.path === details.event);
        if (!sub) {
            // We don't know this subscription so we weren't notifying in the first place. Ignore
            return;
        }

        // Stop subscription
        this.storage.subscriptions.remove(details.path, details.event, sub.callback);
    }

    protected async handleMessage(message: IMessage) {
        switch (message.type) {
            case 'hello': return this.addPeer(message.from, message.to !== this.id);
            case 'bye': return this.removePeer(message.from, true);
            case 'master-ack': return this.acknowledgeMaster(message.from);
            case 'subscribe': return this.addRemoteSubscription(message.from, message.data);
            case 'unsubscribe': return this.cancelRemoteSubscription(message.from, message.data);
            case 'event': {
                if (!this._eventsEnabled) {
                    // IPC event handling is disabled for this client. Ignore message.
                    break;
                }
                const eventMessage = message as IEventMessage;
                const context = eventMessage.data.context || {};
                context.acebase_ipc = { type: this.ipcType, origin: eventMessage.from }; // Add IPC details

                // Other peer raised an event we are monitoring
                const subscriptions = this.ourSubscriptions.filter(sub => sub.event === eventMessage.event && sub.path === eventMessage.path);
                subscriptions.forEach(sub => {
                    sub.callback(null, eventMessage.data.path, eventMessage.data.val, eventMessage.data.previous, context);
                });
                break;
            }

            case 'lock-request': {
                // Lock request sent by worker to master
                if (!this.isMaster) {
                    throw new Error(`Workers are not supposed to receive lock requests!`);
                }

                const request = message as ILockRequestMessage;
                if (this._exiting && this.masterCanBeReplaced && !this._locks.some(l => l.tid === request.data.tid && l.granted)) {
                    // Don't grant new transaction locks while exiting, the requester will retry with the next master
                    return;
                }
                const result: ILockResponseMessage = { type: 'lock-result', id: request.id, from: this.id, to: request.from, ok: true, data: undefined };
                try {
                    const lock = await this.lock(request.data);
                    result.data = {
                        id: lock.id,
                        path: lock.path,
                        tid: lock.tid,
                        write: lock.forWriting,
                        expires: lock.expires,
                        comment: lock.comment,
                    };
                }
                catch(err) {
                    result.ok = false;
                    result.reason = err.stack || err.message || err;
                }
                return this.sendMessage(result);
            }

            case 'lock-result': {
                // Lock result sent from master to worker
                if (this.isMaster) {
                    throw new Error(`Masters are not supposed to receive results for lock requests!`);
                }

                const result = message as ILockResponseMessage;
                const request = this._requests.get(result.id);
                if (typeof request !== 'object') {
                    throw new Error(`The request must be known to us!`);
                }

                if (result.ok) {
                    request.resolve(result.data);
                }
                else {
                    request.reject(new Error(result.reason));
                }
                return;
            }

            case 'unlock-request': {
                // lock release request sent from worker to master
                if (!this.isMaster) {
                    throw new Error(`Workers are not supposed to receive unlock requests!`);
                }

                const request = message as IUnlockRequestMessage;
                const result: IUnlockResponseMessage = { type: 'unlock-result', id: request.id, from: this.id, to: request.from, ok: true, data: { id: request.data.id } };
                try {
                    const lockInfo = this._locks.find(l => l.lock?.id === request.data.id); // this._locks.get(request.data.id);
                    await lockInfo.lock.release(); //this.unlock(request.data.id);
                }
                catch(err) {
                    result.ok = false;
                    result.reason = err.stack || err.message || err;
                }
                return this.sendMessage(result);
            }

            case 'unlock-result': {
                // lock release result sent from master to worker
                if (this.isMaster) {
                    throw new Error(`Masters are not supposed to receive results for unlock requests!`);
                }

                const result = message as IUnlockResponseMessage;
                const request = this._requests.get(result.id);
                if (typeof request !== 'object') {
                    throw new Error(`The request must be known to us!`);
                }

                if (result.ok) {
                    request.resolve(result.data);
                }
                else {
                    request.reject(new Error(result.reason));
                }
                return;
            }

            case 'move-lock-request': {
                // move lock request sent from worker to master
                if (!this.isMaster) {
                    throw new Error(`Workers are not supposed to receive move lock requests!`);
                }

                const request = message as IMoveLockRequestMessage;
                const result: ILockResponseMessage = { type: 'lock-result', id: request.id, from: this.id, to: request.from, ok: true, data: undefined };
                try {
                    let movedLock: IAceBaseIPCLock;
                    // const lock = this._locks.get(request.data.id);
                    const lockRequest = this._locks.find(r => r.lock?.id === request.data.id);
                    if (request.data.move_to === 'parent') {
                        movedLock = await lockRequest.lock.moveToParent();
                    }
                    else {
                        throw new Error(`Unknown lock move_to "${request.data.move_to}"`);
                    }
                    // this._locks.delete(request.data.id);
                    // this._locks.set(movedLock.id, movedLock);
                    lockRequest.lock = movedLock;

                    result.data = {
                        id: movedLock.id,
                        path: movedLock.path,
                        tid: movedLock.tid,
                        write: movedLock.forWriting,
                        expires: movedLock.expires,
                        comment: movedLock.comment,
                    };
                }
                catch(err) {
                    result.ok = false;
                    result.reason = err.stack || err.message || err;
                }
                return this.sendMessage(result);
            }

            case 'notification': {
                // Custom notification received - raise event
                return this.emit('notification', message);
            }

            case 'request': {
                // Custom message received - raise event
                return this.emit('request', message);
            }

            case 'result': {
                // Result of custom request received - raise event
                const result = message as IResponseMessage;
                const request = this._requests.get(result.id);
                if (typeof request !== 'object') {
                    throw new Error(`Result of unknown request received`);
                }

                if (result.ok) {
                    request.resolve(result.data);
                }
                else {
                    request.reject(new Error(result.reason));
                }
            }

        }
    }

    protected _locks = [] as InternalLockInfo[];

    /**
     * Acquires a lock. If this peer is a worker, it will request the lock from the master
     * @param details
     */
    public async lock(details:ILockRequestData): Promise<IAceBaseIPCLock> { // With methods release(), moveToParent() etc

        if (this._exiting) {
            // Peer is exiting. Do we have an existing lock with requested tid? If not, deny request.
            const tidApproved = this._locks.find(l => l.tid === details.tid && l.granted);
            if (!tidApproved) {
                // We have no previously granted locks for this transaction. Deny.
                throw new AceBaseIPCPeerExitingError('new transaction lock denied because the IPC peer is exiting');
            }
        }

        const removeLock = (lockInfo: InternalLockInfo) => this.removeLockInfo(lockInfo);

        await this.masterKnown;

        if (this.isMaster) {
            // Master
            if (this.recovery && !details.reacquire) {
                // Locks granted by the previous master must be re-acquired first
                await this.recovery.done;
            }
            const lockInfo: InternalLockInfo = { tid: details.tid, granted: false, request: details, lock: null };
            this._locks.push(lockInfo);
            const lock: NodeLock = await this._nodeLocker.lock(details.path, details.tid, details.write, details.comment);
            lockInfo.tid = lock.tid;
            lockInfo.granted = true;
            lockInfo.lock = this.createMasterLock(lockInfo, lock, removeLock);
            return lockInfo.lock;
        }
        else {
            // Worker
            const lockInfo: InternalLockInfo = { tid: details.tid, granted: false, request: details, lock: null };
            this._locks.push(lockInfo);

            const createIPCLock = (result: ILockResponseData): IAceBaseIPCLock => {
                lockInfo.granted = true;
                lockInfo.tid = result.tid;
                const lock: IAceBaseIPCLock = lockInfo.lock = {
                    id: result.id,
                    tid: result.tid,
                    path: result.path,
                    forWriting: result.write,
                    state: LOCK_STATE.LOCKED,
                    expires: result.expires,
                    comment: result.comment,
                    release: async () => {
                        // eslint-disable-next-line no-constant-condition
                        while (true) {
                            if (lockInfo.lock !== lock) {
                                // We became the master, the lock was converted to a master lock
                                return lockInfo.lock.release();
                            }
                            const req: IUnlockRequestMessage = { type: 'unlock-request', id: ID.generate(), from: this.id, to: this.masterPeerId, data: { id: lock.id } };
                            try {
                                await this.request(req);
                                break;
                            }
                            catch (err) {
                                // If the master changed, the lock was re-acquired from the new master: try again
                                if (!(err instanceof MasterChangedError)) { throw err; }
                            }
                        }
                        lock.state = LOCK_STATE.DONE;
                        removeLock(lockInfo);
                    },
                    moveToParent: async () => {
                        let result: ILockResponseData;
                        // eslint-disable-next-line no-constant-condition
                        while (true) {
                            if (lockInfo.lock !== lock) {
                                // We became the master, the lock was converted to a master lock
                                return lockInfo.lock.moveToParent();
                            }
                            const req: IMoveLockRequestMessage = { type: 'move-lock-request', id: ID.generate(), from: this.id, to: this.masterPeerId, data: { id: lock.id, move_to: 'parent' } };
                            try {
                                result = await this.request(req) as ILockResponseData;
                                break;
                            }
                            catch(err) {
                                if (err instanceof MasterChangedError) { continue; }
                                // We didn't get new lock?!
                                lock.state = LOCK_STATE.DONE;
                                removeLock(lockInfo);
                                throw err;
                            }
                        }
                        return createIPCLock(result);
                    },
                };
                return lock;
            };

            const req: ILockRequestMessage = { type: 'lock-request', id: ID.generate(), from: this.id, to: this.masterPeerId, data: details };

            let result:ILockResponseData, err: Error;
            try {
                result = await this.request(req) as ILockResponseData;
            }
            catch (e) {
                err = e;
                result = null;
            }
            if (err) {
                removeLock(lockInfo);
                if (err instanceof MasterChangedError) {
                    // Request again from the new master (which might be us)
                    return this.lock(details);
                }
                throw err;
            }
            return createIPCLock(result);
        }
    }

    private createMasterLock(lockInfo: InternalLockInfo, lock: NodeLock, removeLock: (lockInfo: InternalLockInfo) => void): IAceBaseIPCLock {
        return {
            get id() { return lock.id; },
            get tid() { return lock.tid; },
            get path() { return lock.path; },
            get forWriting() { return lock.forWriting; },
            get expires() { return lock.expires; },
            get comment() { return lock.comment; },
            get state() { return lock.state; },
            release: async () => {
                await lock.release();
                removeLock(lockInfo);
            },
            moveToParent: async () => {
                const parentLock = await lock.moveToParent();
                lockInfo.lock = this.createMasterLock(lockInfo, parentLock, removeLock);
                return lockInfo.lock;
            },
        };
    }

    private removeLockInfo(lockInfo: InternalLockInfo) {
        const index = this._locks.indexOf(lockInfo);
        index >= 0 && this._locks.splice(index, 1);
        if (this._locks.length === 0) {
            this.emit('locks-cleared');
        }
    }

    /**
     * To be called by IPC implementations when another peer became the master, or this peer became the master
     * (eg because the previous master's browser tab was closed). Locks granted by the previous master are
     * re-acquired from the new master, pending requests to the previous master are retried with the new master.
     * If this peer became the master, it emits a "promoted" event, and it will wait for the other known peers
     * to re-acquire their locks before granting new locks.
     * @param masterPeerId id of the new master
     */
    protected async changeMaster(masterPeerId: string) {
        const previous = this.masterPeerId;
        if (previous === masterPeerId) { return; }
        this.masterPeerId = masterPeerId;
        if (typeof previous === 'undefined') {
            // Master was not known yet, nothing to hand over
            return;
        }
        this.logger.info(`IPC master changed from ${previous} to ${masterPeerId}${this.isMaster ? ' (this peer)' : ''}`);

        if (this.masterCanBeReplaced) {
            // The previous master gave up its role because it exited or was closed
            this.removePeer(previous, true);
        }

        if (this.isMaster) {
            const peers = new Set(this.peers.map(peer => peer.id));
            if (peers.size > 0) {
                let finish: () => void;
                const done = new Promise<void>(resolve => finish = resolve);
                const timeout = setTimeout(() => {
                    this.logger.warn(`Not all IPC peers acknowledged the new master in time: ${[...this.recovery?.peers ?? []].join(', ')}`);
                    this.recovery?.finish();
                }, MASTER_RECOVERY_TIMEOUT);
                this.recovery = {
                    peers,
                    done,
                    finish: () => {
                        clearTimeout(timeout);
                        this.recovery = null;
                        finish();
                    },
                };
            }
            this.emit('promoted');
        }

        // Re-acquire locks granted by the previous master
        const granted = this._locks.filter(lockInfo => lockInfo.granted && lockInfo.lock);
        await Promise.all(granted.map(async lockInfo => {
            const { path, tid, forWriting, comment } = lockInfo.lock;
            try {
                if (this.isMaster) {
                    const lock = await this._nodeLocker.lock(path, tid, forWriting, comment);
                    lockInfo.lock = this.createMasterLock(lockInfo, lock, lockInfo => this.removeLockInfo(lockInfo));
                }
                else {
                    const req: ILockRequestMessage = { type: 'lock-request', id: ID.generate(), from: this.id, to: this.masterPeerId, data: { path, write: forWriting, tid, comment, reacquire: true } };
                    const result = await this.request(req) as ILockResponseData;
                    lockInfo.lock.id = result.id;
                    lockInfo.lock.expires = result.expires;
                }
            }
            catch (err) {
                this.logger.error(`Could not re-acquire lock on "/${path}" from new IPC master:`, err);
            }
        }));

        // Pending requests were sent to the previous master: let them fail, the requesting code retries them
        for (const { request, reject } of [...this._requests.values()]) {
            if (request.to === previous) {
                reject(new MasterChangedError());
            }
        }

        if (!this.isMaster) {
            // Let the new master know we're done re-acquiring locks
            this.sendMessage({ type: 'master-ack', from: this.id, to: masterPeerId });
        }
    }

    private acknowledgeMaster(peerId: string) {
        if (!this.recovery) { return; }
        this.recovery.peers.delete(peerId);
        if (this.recovery.peers.size === 0) {
            this.recovery.finish();
        }
    }

    private _requests:Map<string, { resolve: (result: any) => void, reject: (err: Error) => void, request: IRequestMessage }> = new Map();
    private async request(req: IRequestMessage): Promise<any> {
        if (this._connectionError) { throw this._connectionError; }
        // Send request, return result promise
        let resolve, reject;
        const done = () => {
            this._requests.delete(req.id);
            if (this._requests.size === 0) { this.onPendingRequestsChange(false); }
        };
        const promise = new Promise((rs, rj) => {
            resolve = (result: any) => {
                done();
                rs(result);
            };
            reject = (err: Error) => {
                done();
                rj(err);
            };
        });
        this._requests.set(req.id, { resolve, reject, request: req });
        if (this._requests.size === 1) { this.onPendingRequestsChange(true); }
        this.sendMessage(req);
        return promise;
    }

    /**
     * Called when this peer starts waiting for responses to its requests (`pending` is `true`), or has received
     * responses to all of them (`pending` is `false`). Can be overridden by IPC implementations that must keep
     * the process alive while waiting for responses.
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    protected onPendingRequestsChange(pending: boolean): void {
        // Nothing to do by default
    }

    /**
     * To be called by worker implementations after they reconnected to a (new) IPC master because the connection
     * to the previous master was lost. Resends all pending requests that are not about to be sent already. If this
     * peer had any granted locks, pending requests are rejected instead: the master that granted the locks is gone,
     * so the state of running transactions is unknown.
     * @param isQueued callback that checks whether a request is already waiting to be sent
     */
    protected resendPendingRequests(isQueued: (request: IRequestMessage) => boolean) {
        const hadGrantedLocks = this._locks.some(l => l.granted);
        if (hadGrantedLocks) {
            this.logger.error(`IPC peer ${this.id} lost its connection to the master while holding locks, rejecting ${this._requests.size} pending requests`);
        }
        for (const { request, reject } of [...this._requests.values()]) {
            if (hadGrantedLocks) {
                reject(new Error('IPC connection to the master was lost'));
            }
            else if (!isQueued(request)) {
                this.sendMessage(request);
            }
        }
    }

    private _connectionError: Error = null;

    /**
     * To be called by worker implementations if they cannot connect to the IPC master. Rejects all pending requests
     * with given error, and makes new requests fail with it too
     * @param err the connection error
     */
    protected failConnection(err: Error) {
        this._connectionError = err;
        for (const { reject } of [...this._requests.values()]) {
            reject(err);
        }
    }

    protected abstract sendMessage(message: IMessage): any;

    /**
     * Sends a custom request to the IPC master
     * @param request
     * @returns
     */
    public async sendRequest(request: any): Promise<any> {
        await this.masterKnown;
        const req: ICustomRequestMessage = { type: 'request', from: this.id, to: this.masterPeerId, id: ID.generate(), data: request };
        try {
            if (this.isMaster) {
                // This peer became the master after the request was made: handle it ourselves
                let resolve: (result: any) => void, reject: (err: Error) => void;
                const promise = new Promise((rs, rj) => { resolve = rs; reject = rj; });
                this._requests.set(req.id, { resolve, reject, request: req });
                promise.finally(() => this._requests.delete(req.id)).catch(() => { /* handled below */ });
                this.emit('request', req);
                return await promise;
            }
            return await this.request(req);
        }
        catch (err) {
            if (err instanceof MasterChangedError) {
                return this.sendRequest(request);
            }
            this.logger.error(err);
            throw err;
        }
    }

    public replyRequest(requestMessage:IRequestMessage, result: any) {
        if (requestMessage.from === this.id) {
            // Request was sent by ourselves (see sendRequest)
            this._requests.get(requestMessage.id)?.resolve(result);
            return;
        }
        const reply:IResponseMessage = { type: 'result', id: requestMessage.id, ok: true, from: this.id, to: requestMessage.from, data: result };
        this.sendMessage(reply);
    }

    /**
     * Sends a custom notification to all IPC peers
     * @param notification
     * @returns
     */
    public sendNotification(notification: any) {
        const msg: ICustomNotificationMessage = { type: 'notification', from: this.id, data: notification };
        this.sendMessage(msg);
    }

    private _eventsEnabled = true;

    /**
     * If ipc event handling is currently enabled
     */
    get eventsEnabled() { return this._eventsEnabled; }

    /**
     * Enables or disables ipc event handling. When disabled, incoming event messages will be ignored.
     */
    set eventsEnabled(enabled: boolean) {
        this.logger.info(`ipc events ${enabled ? 'enabled' : 'disabled'}`);
        this._eventsEnabled = enabled;
    }

}

// interface IAceBasePrivateAPI {
//     api: {
//         subscribe(path: string, event: string, callback: (err: Error, path: string, value: any, previous: any, eventContext: any) => void): Promise<void>
//         unsubscribe(path: string, event?: string, callback?: (err: Error, path: string, value: any, previous: any, eventContext: any) => void): Promise<void>
//     }
// }

export interface IAceBaseIPCLock {
    id: number
    tid: string
    path: string
    forWriting: boolean
    comment: string
    expires: number
    state: string
    release(comment?: string): Promise<void>
    moveToParent(): Promise<IAceBaseIPCLock>
}

export type AceBaseSubscribeCallback = (error: Error, path: string, newValue: any, oldValue: any, eventContext: any) => void

export interface IMessage {
    /**
     * Message type, determines how to handle data
     */
    type: string
    /**
     * Who sends this message
     */
    from: string
    /**
     * Who is this message for (not present for broadcast messages)
     */
    to?: string
    /**
     * Optional payload
     */
    data?: any
}

export interface IHelloMessage extends IMessage {
    type: 'hello'
    data: void
}

export interface IByeMessage extends IMessage {
    type: 'bye'
    data: void
}

export interface IPulseMessage extends IMessage {
    type: 'pulse'
    data: void
}

export interface ICustomNotificationMessage extends IMessage {
    type: 'notification'
    data: any
}

export type AceBaseEventType = string; //'value' | 'child_added' | 'child_changed' | 'child_removed' | 'mutated' | 'mutations' | 'notify_value' | 'notify_child_added' | 'notify_child_changed' | 'notify_child_removed' | 'notify_mutated' | 'notify_mutations'

export interface ISubscriptionData {
    path: string
    event: AceBaseEventType
}

export interface ISubscribeMessage extends IMessage {
    type: 'subscribe'
    data: ISubscriptionData
}

export interface IUnsubscribeMessage extends IMessage {
    type: 'unsubscribe',
    data: ISubscriptionData
}

export interface IEventMessage extends IMessage {
    type: 'event'
    event: AceBaseEventType
    /**
     * Path the subscription is on
     */
    path: string
    data: {
        /**
         * The path the event fires on
         */
        path: string
        val?: any
        previous?: any
        context: any
    }
}

export interface IRequestMessage extends IMessage {
    id: string
}

export interface ILockRequestData {
    path: string
    write: boolean
    tid: string
    comment: string
    /** Set if the lock was granted by a previous master, and is now re-acquired from the new master */
    reacquire?: boolean
}

export interface ILockRequestMessage extends IRequestMessage {
    type: 'lock-request'
    data: ILockRequestData
}

export interface IUnlockRequestData {
    id: number
}

export interface IUnlockRequestMessage extends IRequestMessage {
    type: 'unlock-request'
    data: IUnlockRequestData
}

export interface IResponseMessage extends IMessage {
    id: string
    ok: boolean
    reason?: string
}

export interface ILockResponseData {
    id: number
    path: string
    write: boolean
    tid: string
    expires: number
    comment: string
}

export interface ILockResponseMessage extends IResponseMessage {
    type: 'lock-result'
    data: ILockResponseData
}

export interface IUnlockResponseData {
    id: number
}

export interface IUnlockResponseMessage extends IResponseMessage {
    type: 'unlock-result'
    data: IUnlockResponseData
}

export interface IMoveLockRequestData {
    id: number
    move_to: 'parent'|'path'
}

export interface IMoveLockRequestMessage extends IRequestMessage {
    type: 'move-lock-request'
    data: IMoveLockRequestData
}

export interface ICustomRequestMessage extends IRequestMessage {
    type: 'request',
    data: any
}
