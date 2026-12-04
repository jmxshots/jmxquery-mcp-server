import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { BcClient, splitNtlmUsername } from '../src/bcClient.js';

// Regression tests for the NTLM transport: credentials must reach node-client-ntlm per request,
// and its `status` field must be honoured so a 401 is never mistaken for success.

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
