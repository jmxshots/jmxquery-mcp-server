import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
    BcClientFactory,
    resolveMcpAccessScope,
    sameAccessScope,
} from '../src/instances/clientFactory.js';
import { EncryptedInstanceRegistry } from '../src/instances/registry.js';
import { executeTool } from '../src/mcp/tools.js';
import { LogService } from '../src/logging/logService.js';

const MASTER_KEY = 'x'.repeat(40);
const GLOBAL_KEY = 'g'.repeat(40);

const setup = async (t: TestContext) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'jmxq-instance-key-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'instances.enc');
    const registry = new EncryptedInstanceRegistry(filePath, MASTER_KEY);
    await registry.load();
    for (const name of ['Alpha', 'Beta']) {
        await registry.createInstance({
            name, authType: 'SSO', baseUrl: `http://bc/${name}/ODataV4/`, technicalCompany: 'CRONUS',
        });
    }
    return { registry, filePath, directory };
};

test('instance MCP API keys are generated, stored encrypted, revealable and removable', async t => {
    const { registry, filePath } = await setup(t);

    const key = await registry.generateMcpApiKey('Alpha');
    assert.match(key, /^jmxq_[A-Za-z0-9_-]{43}$/);
    const alpha = registry.listPublicInstances().find(instance => instance.name === 'Alpha')!;
    assert.equal(alpha.hasMcpApiKey, true);
    assert.equal('mcpApiKey' in alpha, false);
    assert.equal(registry.getSecret('Alpha', 'mcpApiKey'), key);
    assert.equal(registry.findInstanceByMcpApiKey(key)?.name, 'Alpha');
    assert.equal(registry.findInstanceByMcpApiKey('jmxq_wrong'), undefined);
    assert.equal(registry.findInstanceByMcpApiKey(undefined), undefined);

    const reloaded = new EncryptedInstanceRegistry(filePath, MASTER_KEY);
    await reloaded.load();
    assert.equal(reloaded.findInstanceByMcpApiKey(key)?.name, 'Alpha');

    const replaced = await registry.generateMcpApiKey('Alpha');
    assert.notEqual(replaced, key);
    assert.equal(registry.findInstanceByMcpApiKey(key), undefined);

    // Editing and switching authentication keep the key.
    await registry.updateInstance('Alpha', { description: 'edited' });
    await registry.updateInstance('Alpha', { authType: 'BASIC', username: 'svc', password: 'pw' });
    assert.equal(registry.findInstanceByMcpApiKey(replaced)?.name, 'Alpha');

    // The key cannot be set through a normal update.
    await assert.rejects(registry.updateInstance('Alpha', { mcpApiKey: 'x'.repeat(40) }));

    const removed = await registry.removeMcpApiKey('Alpha');
    assert.equal(removed.hasMcpApiKey, undefined);
    assert.equal(registry.findInstanceByMcpApiKey(replaced), undefined);
    assert.throws(() => registry.getSecret('Alpha', 'mcpApiKey'));
});

test('access scope: global key sees all, instance key sees its instance, no key sees unprotected ones', async t => {
    const { registry } = await setup(t);
    const alphaKey = await registry.generateMcpApiKey('Alpha');
    const factory = new BcClientFactory(registry);
    const names = (token: string | undefined, globalKey: string | undefined) => {
        const scope = resolveMcpAccessScope(token, globalKey, registry);
        return scope ? factory.forScope(scope).listInstances().map(instance => instance.name) : null;
    };

    // Global key configured.
    assert.deepEqual(names(GLOBAL_KEY, GLOBAL_KEY), ['Alpha', 'Beta']);
    assert.deepEqual(names(alphaKey, GLOBAL_KEY), ['Alpha']);
    assert.equal(names(undefined, GLOBAL_KEY), null);
    assert.equal(names('wrong', GLOBAL_KEY), null);

    // No global key: open server, but Alpha stays protected by its own key.
    assert.deepEqual(names(undefined, undefined), ['Beta']);
    assert.deepEqual(names('wrong', ''), ['Beta']);
    assert.deepEqual(names(alphaKey, undefined), ['Alpha']);
});

test('a scoped connection cannot use hidden instances through MCP tools', async t => {
    const { registry, directory } = await setup(t);
    await registry.generateMcpApiKey('Alpha');
    const factory = new BcClientFactory(registry);
    const logService = new LogService(path.join(directory, 'logs'), 30, 1000);
    const betaKey = await registry.generateMcpApiKey('Beta');
    const scope = resolveMcpAccessScope(betaKey, GLOBAL_KEY, registry)!;
    const access = factory.forScope(scope);

    const listed = await executeTool('jmxq_listInstances', {}, access, logService);
    assert.deepEqual(
        (listed.structuredContent as { enabledInstances: unknown[] }).enabledInstances,
        [{ bcInstance: 'Beta' }],
    );

    const denied = await executeTool('jmxq_getGrammar', { bcInstance: 'Alpha' }, access, logService);
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /Instance 'Alpha' was not found/);
    assert.doesNotThrow(() => access.resolveEnabledInstance('Beta'));
});

test('SSE messages must carry the same access scope as their session', () => {
    assert.equal(sameAccessScope({ kind: 'all' }, { kind: 'all' }), true);
    assert.equal(sameAccessScope({ kind: 'unprotected' }, { kind: 'unprotected' }), true);
    assert.equal(sameAccessScope({ kind: 'instance', instanceId: 'a' }, { kind: 'instance', instanceId: 'a' }), true);
    assert.equal(sameAccessScope({ kind: 'instance', instanceId: 'a' }, { kind: 'instance', instanceId: 'b' }), false);
    assert.equal(sameAccessScope({ kind: 'instance', instanceId: 'a' }, { kind: 'all' }), false);
    assert.equal(sameAccessScope({ kind: 'all' }, { kind: 'unprotected' }), false);
});
