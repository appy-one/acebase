import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { RemoteIPCPeer, RemoteIPCServerConfig } from '../ipc/remote';
import { AceBaseIPCPeer } from '../ipc/ipc';

/**
 * Creates a self-signed certificate for localhost using openssl, returns null if openssl is not available
 */
function createCertificate() {
    const dir = mkdtempSync(join(tmpdir(), 'acebase-ipc-cert-'));
    try {
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
            '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
            '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
        ], { stdio: 'ignore' });
        return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
    }
    catch {
        return null;
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Minimal stand-in for acebase-ipc-server: websocket and http(s) endpoints on the same port
 */
class FakeIPCServer {
    server: http.Server | https.Server;
    wss: WebSocketServer;
    socket: WebSocket;
    connectUrl: URL;
    connections = 0;
    closeCodes: number[] = [];
    requests: Array<{ method: string; url: URL; body: string }> = [];
    largeMessages: Record<string, string> = {};

    constructor(tlsOptions?: { key: string; cert: string }) {
        const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                const url = new URL(req.url, 'http://localhost');
                this.requests.push({ method: req.method, url, body });
                if (url.searchParams.get('t') !== 'se&cr=t') {
                    res.writeHead(403).end();
                }
                else if (req.method === 'GET' && url.pathname.endsWith('/receive')) {
                    const msg = this.largeMessages[url.searchParams.get('msg')];
                    msg ? res.end(msg) : res.writeHead(404).end();
                }
                else {
                    res.end('DONE');
                }
            });
        };
        this.server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
        this.wss = new WebSocketServer({ server: this.server });
        this.wss.on('connection', (socket, req) => {
            this.socket = socket;
            this.connectUrl = new URL(req.url, 'http://localhost');
            this.connections++;
            socket.on('close', code => this.closeCodes.push(code));
            socket.send('welcome:' + JSON.stringify({ maxPayload: 100 }));
        });
    }

    listen(port = 0) {
        return new Promise<number>(resolve => this.server.listen(port, 'localhost', () => resolve((this.server.address() as AddressInfo).port)));
    }

    async waitForConnection(count = 1) {
        while (this.connections < count) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }

    async waitForRequest(method: string) {
        while (!this.requests.some(r => r.method === method)) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        return this.requests.find(r => r.method === method);
    }

    close() {
        this.wss.clients.forEach(client => client.terminate());
        this.wss.close();
        return new Promise(resolve => this.server.close(resolve));
    }
}

const noop = (): void => undefined;
const fakeStorage = () => ({
    name: 'testdb',
    settings: { lockTimeout: 120 },
    logger: { trace: noop, debug: noop, log: noop, info: noop, warn: noop, error: noop },
    on: noop,
} as any);

describe('Remote IPC', () => {
    const token = 'se&cr=t'; // Contains URL special characters on purpose

    async function testLargeMessages(ssl: boolean, server: FakeIPCServer) {
        const port = await server.listen();
        const config: RemoteIPCServerConfig = { dbname: 'testdb', host: 'localhost', port, ssl, token, role: 'worker' };
        const peer = new RemoteIPCPeer(fakeStorage(), config);
        try {
            await server.waitForConnection();
            expect(server.connectUrl.searchParams.get('t')).toBe(token);

            // Wait for welcome message to be processed
            await new Promise(resolve => setTimeout(resolve, 50));

            // Send a message larger than maxPayload: must be POSTed
            const largeMessage = { type: 'notification', from: 'peer', data: 'x'.repeat(500) } as any;
            peer.sendMessage(largeMessage);
            const post = await server.waitForRequest('POST');
            expect(post.url.searchParams.get('t')).toBe(token);
            expect(JSON.parse(post.body)).toEqual(largeMessage);

            // Receive a large message: must be fetched with GET
            const handleMessage = spyOn(AceBaseIPCPeer.prototype as any, 'handleMessage');
            const incoming = { type: 'notification', from: 'other', data: 'y'.repeat(500) };
            server.largeMessages['1'] = JSON.stringify(incoming);
            server.socket.send('get:1');
            const get = await server.waitForRequest('GET');
            expect(get.url.searchParams.get('t')).toBe(token);
            while (handleMessage.calls.count() === 0) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(handleMessage).toHaveBeenCalledWith(incoming);
        }
        finally {
            await peer.exit();
            await server.close();
        }
    }

    it('sends and receives large messages over http when ssl is disabled', async () => {
        await testLargeMessages(false, new FakeIPCServer());
    });

    it('keeps retrying to connect until the server is available', async () => {
        // Get a free port, then stop listening so the first connection attempts fail
        let server = new FakeIPCServer();
        const port = await server.listen();
        await server.close();

        const peer = new RemoteIPCPeer(fakeStorage(), { dbname: 'testdb', host: 'localhost', port, token, role: 'worker' });
        try {
            await new Promise(resolve => setTimeout(resolve, 2500)); // Allows 3 failed attempts
            server = new FakeIPCServer();
            await server.listen(port);
            await server.waitForConnection();
        }
        finally {
            await peer.exit();
            await server.close();
        }
    }, 10000);

    it('reconnects when the server does not respond to pings', async () => {
        const server = new FakeIPCServer();
        const port = await server.listen();
        const peer = new RemoteIPCPeer(fakeStorage(), { dbname: 'testdb', host: 'localhost', port, token, role: 'worker' });
        try {
            await server.waitForConnection();
            // FakeIPCServer does not reply to pings, client closes the connection after 10s and reconnects
            await server.waitForConnection(2);
            expect(server.closeCodes).toEqual([4001]);
        }
        finally {
            await peer.exit();
            await server.close();
        }
    }, 15000);

    describe('with ssl', () => {
        let certificate: { key: string; cert: string };
        let defaultCACertificates: string[];

        beforeAll(() => {
            // tls.setDefaultCACertificates is available since Node.js v22.19
            if (typeof (tls as any).setDefaultCACertificates !== 'function') { return; }
            certificate = createCertificate();
            if (!certificate) { return; }
            defaultCACertificates = (tls as any).getCACertificates('default');
            (tls as any).setDefaultCACertificates([...defaultCACertificates, certificate.cert]);
        });

        afterAll(() => {
            defaultCACertificates && (tls as any).setDefaultCACertificates(defaultCACertificates);
        });

        it('sends and receives large messages over https', async () => {
            if (!certificate) { return pending('requires openssl and Node.js v22.19+'); }
            await testLargeMessages(true, new FakeIPCServer(certificate));
        });

        it('rejects untrusted server certificates', async () => {
            if (!certificate) { return pending('requires openssl and Node.js v22.19+'); }
            const untrusted = createCertificate(); // Not added to the trusted CAs
            const server = new FakeIPCServer(untrusted);
            const port = await server.listen();
            try {
                // Only test fetch, so the peer does not try to connect the websocket
                const peer = Object.create(RemoteIPCPeer.prototype) as RemoteIPCPeer;
                (peer as any).config = { dbname: 'testdb', host: 'localhost', port, ssl: true, token, role: 'worker' };
                await expectAsync(peer.fetch('GET', `/testdb/receive?id=peer&msg=1&t=${encodeURIComponent(token)}`)).toBeRejectedWithError(/self.signed certificate/);
                expect(server.requests.length).toBe(0);
            }
            finally {
                await server.close();
            }
        });
    });
});
