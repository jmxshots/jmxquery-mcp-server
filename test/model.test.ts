import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { EncryptedInstanceRegistry } from '../src/instances/registry.js';
import {
    connectionConfigSchema,
    instanceCreateSchema,
    instanceSchema,
    instanceStoreSchema,
    instanceUpdateSchema,
} from '../src/instances/model.js';

// Guards the schema behavior that changed between zod 3 and zod 4 (formats, defaults, strict objects).

const timestamp = new Date().toISOString();

test('instance create applies trimming and defaults', () => {
    const parsed = instanceCreateSchema.parse({
        name: '  Production  ',
        authType: 'BASIC',
        baseUrl: 'https://bc.example.test:7048/BC/ODataV4/',
        username: 'svc',
        password: 'secret',
        technicalCompany: ' CRONUS ',
    });
    assert.equal(parsed.name, 'Production');
    assert.equal(parsed.technicalCompany, 'CRONUS');
    assert.equal(parsed.description, '');
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.timeoutMs, 60000);
});

test('OAuth instances default the environment to Production', () => {
    const parsed = instanceCreateSchema.parse({
        name: 'SaaS', authType: 'OAUTH', tenantId: 't', clientId: 'c', clientSecret: 's', technicalCompany: 'CRONUS',
    });
    assert.equal(parsed.authType === 'OAUTH' && parsed.environment, 'Production');
});

test('stored instances accept generated ids and ISO timestamps', () => {
    const instance = {
        id: randomUUID(), name: 'SSO', description: '', enabled: true, timeoutMs: 60000,
        technicalCompany: 'CRONUS', createdAt: timestamp, updatedAt: timestamp,
        authType: 'SSO', baseUrl: 'http://bcserver:7048/BC/ODataV4/',
    };
    assert.equal(instanceSchema.safeParse(instance).success, true);
    assert.equal(instanceSchema.safeParse({ ...instance, id: 'not-a-uuid' }).success, false);
    assert.equal(instanceSchema.safeParse({ ...instance, createdAt: '2026-01-01' }).success, false);
    assert.equal(instanceStoreSchema.parse({ version: 1 }).instances.length, 0);
});

test('base URLs must be absolute URLs', () => {
    const base = { authType: 'SSO' as const };
    for (const baseUrl of ['https://bc.example.test/BC/ODataV4/', 'http://localhost:7048/BC/ODataV4']) {
        assert.equal(connectionConfigSchema.safeParse({ ...base, baseUrl }).success, true, baseUrl);
    }
    for (const baseUrl of ['not a url', '/BC/ODataV4/', '']) {
        assert.equal(connectionConfigSchema.safeParse({ ...base, baseUrl }).success, false, baseUrl);
    }
});

test('instance updates reject unknown fields and invalid values', () => {
    assert.deepEqual(instanceUpdateSchema.parse({ enabled: false, description: ' x ' }), { enabled: false, description: 'x' });
    assert.equal(instanceUpdateSchema.safeParse({ authType: 'BASIC' }).success, true);
    assert.equal(instanceUpdateSchema.safeParse({ authType: 'KERBEROS' }).success, false);
    assert.equal(instanceUpdateSchema.safeParse({ unexpected: true }).success, false);
    assert.equal(instanceUpdateSchema.safeParse({ baseUrl: 'not a url' }).success, false);
    assert.equal(instanceUpdateSchema.safeParse({ timeoutMs: 0 }).success, false);
    assert.equal(instanceUpdateSchema.safeParse({ timeoutMs: 1.5 }).success, false);
});

const createRegistry = async (t: TestContext) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'jmxq-auth-switch-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'instances.enc');
    const registry = new EncryptedInstanceRegistry(filePath, 'x'.repeat(40));
    await registry.load();
    return { registry, filePath };
};

test('updating an instance can switch its authentication type', async (t) => {
    const { registry, filePath } = await createRegistry(t);
    const created = await registry.createInstance({
        name: 'OnPrem', authType: 'SSO', baseUrl: 'http://bc:7048/BC/ODataV4/', technicalCompany: 'CRONUS',
        description: 'keep me', timeoutMs: 30000,
    });

    // SSO -> BASIC keeps the base URL and identity, requires the new credentials.
    await assert.rejects(registry.updateInstance('OnPrem', { authType: 'BASIC', username: 'svc' }));
    const basic = await registry.updateInstance('OnPrem', { authType: 'BASIC', username: 'svc', password: 'pw' });
    assert.equal(basic.authType, 'BASIC');
    assert.equal(basic.id, created.id);
    assert.equal(basic.createdAt, created.createdAt);
    assert.equal(basic.description, 'keep me');
    assert.equal(basic.timeoutMs, 30000);
    assert.equal(basic.authType === 'BASIC' && basic.baseUrl, 'http://bc:7048/BC/ODataV4/');
    assert.equal(basic.hasPassword, true);

    // BASIC -> NTLM carries over username and the stored password.
    await registry.updateInstance('OnPrem', { authType: 'NTLM' });
    assert.equal(registry.getSecret('OnPrem', 'password'), 'pw');

    // NTLM -> OAUTH drops the old credentials entirely.
    await assert.rejects(registry.updateInstance('OnPrem', { authType: 'OAUTH', tenantId: 't', clientId: 'c' }));
    await assert.rejects(
        registry.updateInstance('OnPrem', { authType: 'OAUTH', baseUrl: 'http://bc/', tenantId: 't', clientId: 'c', clientSecret: 's' }),
        /not valid for OAUTH/,
    );
    const oauth = await registry.updateInstance('OnPrem', { authType: 'OAUTH', tenantId: 't', clientId: 'c', clientSecret: 's' });
    assert.equal(oauth.authType, 'OAUTH');
    assert.equal(oauth.hasPassword, undefined);
    assert.equal(oauth.hasClientSecret, true);
    assert.equal('baseUrl' in oauth, false);
    assert.equal('username' in oauth, false);
    assert.throws(() => registry.getSecret('OnPrem', 'password'));

    // The switch is persisted.
    const reloaded = new EncryptedInstanceRegistry(filePath, 'x'.repeat(40));
    await reloaded.load();
    assert.equal(reloaded.listPublicInstances()[0].authType, 'OAUTH');
});

test('updates without an authentication switch still reject foreign fields', async (t) => {
    const { registry } = await createRegistry(t);
    await registry.createInstance({
        name: 'OnPrem', authType: 'SSO', baseUrl: 'http://bc:7048/BC/ODataV4/', technicalCompany: 'CRONUS',
    });
    await assert.rejects(registry.updateInstance('OnPrem', { password: 'pw' }), /not valid for SSO/);
    const same = await registry.updateInstance('OnPrem', { authType: 'SSO', description: 'x' });
    assert.equal(same.description, 'x');
});
