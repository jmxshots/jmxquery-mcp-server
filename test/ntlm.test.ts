import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { BcClient, splitNtlmUsername } from '../src/bcClient.js';

// Regression tests for the NTLM transport: credentials must be sent when the server asks for them,
// the HTTP status must be honoured so a 401 is never mistaken for success, and response bodies
// must arrive complete.

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const startServer = async (t: TestContext, handler: Handler) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/BC/ODataV4/`;
};

const ntlmClient = (baseUrl: string, username = 'svc', password = 'pw') => new BcClient({
    id: crypto.randomUUID(),
    name: 'NTLM test',
    description: '',
    enabled: true,
    timeoutMs: 10000,
    technicalCompany: 'CRONUS',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    authType: 'NTLM',
    baseUrl,
    username,
    password,
});

test('splitNtlmUsername separates DOMAIN\\user and leaves other forms alone', () => {
    assert.deepEqual(splitNtlmUsername('p4d\\service'), { user: 'service', domain: 'p4d' });
    assert.deepEqual(splitNtlmUsername('service@p4d.intern'), { user: 'service@p4d.intern', domain: undefined });
    assert.deepEqual(splitNtlmUsername('service'), { user: 'service', domain: undefined });
    assert.deepEqual(splitNtlmUsername('\\service'), { user: '\\service', domain: undefined });
});

test('NTLM connection test fails on HTTP 401 instead of passing silently', async t => {
    const baseUrl = await startServer(t, (_request, response) => {
        response.writeHead(401);
        response.end();
    });
    await assert.rejects(ntlmClient(baseUrl).testConnection(), /HTTP 401/);
});

test('NTLM requests send the configured credentials when the server asks for them', async t => {
    const authorizations: Array<string | undefined> = [];
    const baseUrl = await startServer(t, (request, response) => {
        authorizations.push(request.headers.authorization);
        if (!request.headers.authorization) {
            // Basic is the challenge the library answers without a real NTLM handshake;
            // it matches scheme names exactly, so no realm parameter.
            response.writeHead(401, { 'WWW-Authenticate': 'Basic' });
            response.end();
            return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ value: [{ name: 'CRONUS AG', displayName: 'CRONUS' }] }));
    });

    const companies = await ntlmClient(baseUrl).listCompanies();

    assert.deepEqual(companies, [{ name: 'CRONUS AG', displayName: 'CRONUS' }]);
    assert.equal(authorizations[0], undefined);
    assert.equal(authorizations[1], `Basic ${Buffer.from('svc:pw').toString('base64')}`);
});

test('NTLM company discovery reports an empty body clearly', async t => {
    const baseUrl = await startServer(t, (_request, response) => {
        response.writeHead(200);
        response.end();
    });
    await assert.rejects(ntlmClient(baseUrl).listCompanies(), /empty response \(HTTP 200\)/);
});

test('NTLM handshake runs on one socket and returns large chunked UTF-8 bodies completely', async t => {
    // Minimal NTLMv2 Type 2 message: no target name, an empty target-info block and a fixed challenge.
    const type2 = Buffer.alloc(52);
    type2.write('NTLMSSP\0', 0, 'ascii');
    type2.writeUInt32LE(2, 8);
    type2.writeUInt32LE(0x880201, 20);
    Buffer.from('0123456789abcdef', 'hex').copy(type2, 24);
    type2.writeUInt16LE(4, 40);
    type2.writeUInt16LE(4, 42);
    type2.writeUInt32LE(48, 44);

    const expected = 'Prüfung Größe Übersicht '.repeat(4000);
    const payload = Buffer.from(JSON.stringify({ value: expected }), 'utf8');
    const splitInsideUmlaut = payload.indexOf(Buffer.from('ü', 'utf8')) + 1;
    const sockets = new Set<unknown>();
    const steps: string[] = [];

    const baseUrl = await startServer(t, (request, response) => {
        request.resume();
        request.on('end', () => {
            const authorization = request.headers.authorization ?? '';
            const messageType = authorization.startsWith('NTLM ')
                ? Buffer.from(authorization.slice(5), 'base64').readUInt32LE(8)
                : 0;
            steps.push(String(messageType));
            if (messageType === 0) {
                response.writeHead(401, { 'WWW-Authenticate': ['Negotiate', 'NTLM'] });
                response.end();
                return;
            }
            sockets.add(request.socket);
            if (messageType === 1) {
                response.writeHead(401, { 'WWW-Authenticate': `NTLM ${type2.toString('base64')}` });
                response.end();
                return;
            }
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.write(payload.subarray(0, splitInsideUmlaut));
            setTimeout(() => {
                response.write(payload.subarray(splitInsideUmlaut, 70000));
                setTimeout(() => response.end(payload.subarray(70000)), 20);
            }, 20);
        });
    });

    const result = await ntlmClient(baseUrl, 'p4d\\svc').callAction('JMXQ_ApiInfoService', 'GetGrammar', 'CRONUS', {});

    assert.equal(result, expected);
    assert.deepEqual(steps, ['0', '1', '3']);
    assert.equal(sockets.size, 1);
});
