import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BcClientFactory } from '../src/instances/clientFactory.js';
import type { PublicInstance } from '../src/instances/model.js';
import { migrateLegacyInstanceStore } from '../src/instances/registry.js';
import { LogService } from '../src/logging/logService.js';
import type { LogService } from '../src/logging/logService.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createInstanceSelection, executeTool } from '../src/mcp/tools.js';
import { describeCompatibility, fetchApiInfo } from '../src/compatibility.js';
import { SERVER_VERSION } from '../src/version.js';

const timestamp = '2026-08-04T00:00:00.000Z';

const createInstance = (
    name: string,
    enabled: boolean,
    technicalCompany: string,
): PublicInstance => ({
    id: crypto.randomUUID(),
    name,
    description: '',
    enabled,
    timeoutMs: 60000,
    createdAt: timestamp,
    updatedAt: timestamp,
    authType: 'SSO',
    baseUrl: `https://${name.toLowerCase()}.example.test/odata`,
    technicalCompany,
});

test('legacy instance stores receive a disabled placeholder company', () => {
    const legacyStore = {
        version: 1,
        instances: [{
            id: 'f4cff2cb-d9bf-4f2d-9c04-fb42354db7bf',
            name: 'Production',
            description: '',
            enabled: true,
            timeoutMs: 60000,
            createdAt: timestamp,
            updatedAt: timestamp,
            authType: 'SSO',
            baseUrl: 'https://production.example.test/odata',
        }],
    };

    assert.deepEqual(migrateLegacyInstanceStore(legacyStore), {
        ...legacyStore,
        instances: [{
            ...legacyStore.instances[0],
            technicalCompany: 'Not configured',
            enabled: false,
        }],
    });
});

test('locked expired log files do not break audit log queries', async () => {
    const logDirectory = mkdtempSync(path.join(tmpdir(), 'jmxquery-log-service-'));
    const logService = new LogService(logDirectory, 30, 1000);
    (logService as any).removeExpiredFiles = async () => {
        throw new Error('EPERM: operation not permitted');
    };

    try {
        await logService.record({
            tool: 'jmxq_listInstances',
            status: 'success',
            durationMs: 12,
            requestId: crypto.randomUUID(),
        });

        assert.equal((await logService.query()).length, 1);
    } finally {
        rmSync(logDirectory, { recursive: true, force: true });
    }
});

test('instance selection exposes only enabled instances', () => {
    const instances = [
        createInstance('Production', true, 'Northwind'),
        createInstance('Sandbox', true, 'Cronus'),
        createInstance('Disabled Instance', false, 'Hidden'),
    ];

    const selection = createInstanceSelection(instances);

    assert.deepEqual(selection.enabledInstances, [
        { bcInstance: 'Production' },
        { bcInstance: 'Sandbox' },
    ]);
    assert.equal(selection.instanceCount, 2);
    assert.equal(selection.selectionRequired, true);
    assert.equal(createInstanceSelection([instances[0]]).selectionRequired, false);
    assert.equal(createInstanceSelection([]).selectionRequired, false);
});

test('MCP protocol teaches the workflow and returns structured targets', async () => {
    const instances = [createInstance('Production', true, 'Northwind')];
    let grammarCompany: string | undefined;
    let executedScript = false;
    const clientFactory = {
        listInstances: () => instances,
        resolve: () => {
            throw new Error('Unexpected target resolution.');
        },
        resolveEnabledInstance: (instanceName: string) => {
            if (instanceName !== 'Production') {
                throw new Error(`Instance '${instanceName}' was not found.`);
            }
            return {
                instance: instances[0],
                client: {
                    callAction: async (_serviceName: string, actionName: string, company: string | undefined) => {
                        grammarCompany = company;
                        if (actionName === 'DescribeExecutionContext') {
                            return { result: { companies: ['Allowed'] } };
                        }
                        if (actionName === 'ExecuteScript') {
                            executedScript = true;
                            return { result: [] };
                        }
                        return 'grammar';
                    },
                },
            };
        },
    } as unknown as BcClientFactory;
    const logService = {
        record: async () => undefined,
    } as unknown as LogService;
    const server = createMcpServer(clientFactory, logService);
    const client = new Client({ name: 'mcp-workflow-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
        assert.match(client.getInstructions() || '', /Call jmxq_listInstances/);
        assert.match(client.getInstructions() || '', /ask the user/);

        const listedTools = await client.listTools();
        const listInstancesTool = listedTools.tools.find(tool => tool.name === 'jmxq_listInstances');
        const grammarTool = listedTools.tools.find(tool => tool.name === 'jmxq_getGrammar');
        const executeScriptTool = listedTools.tools.find(tool => tool.name === 'jmxq_executeScript');
        assert.equal(listInstancesTool?.annotations?.readOnlyHint, true);
        assert.ok(listInstancesTool?.outputSchema);
        assert.deepEqual(grammarTool?.inputSchema.required, ['bcInstance']);
        assert.deepEqual(executeScriptTool?.inputSchema.required, ['bcInstance', 'executionContextCode', 'executionCompany', 'script']);
        assert.equal(executeScriptTool?.annotations?.readOnlyHint, false);
        assert.equal(executeScriptTool?.annotations?.destructiveHint, true);

        const instanceResult = await client.callTool({ name: 'jmxq_listInstances', arguments: {} });
        assert.deepEqual(instanceResult.structuredContent, {
            instances,
            enabledInstances: [
                { bcInstance: 'Production' },
            ],
            instanceCount: 1,
            selectionRequired: false,
        });
        assert.equal(JSON.parse((instanceResult.content[0] as { text: string }).text)[0].name, 'Production');

        const missingTargetResult = await client.callTool({ name: 'jmxq_getGrammar', arguments: {} });
        assert.equal(missingTargetResult.isError, true);
        assert.match((missingTargetResult.content[0] as { text: string }).text, /structuredContent\.enabledInstances/);

        const grammarResult = await client.callTool({
            name: 'jmxq_getGrammar',
            arguments: { bcInstance: 'Production' },
        });
        assert.equal(grammarResult.isError, undefined);
        assert.equal(grammarCompany, 'Northwind');

        const blockedExecutionResult = await client.callTool({
            name: 'jmxq_executeScript',
            arguments: {
                bcInstance: 'Production',
                executionContextCode: 'ALL',
                executionCompany: 'Blocked',
                script: 'FROM Item AS i | SELECT COUNT(*) AS ArticleCount',
            },
        });
        assert.equal(blockedExecutionResult.isError, true);
        assert.match((blockedExecutionResult.content[0] as { text: string }).text, /not allowed/);
        assert.equal(executedScript, false);

        const invalidTargetResult = await client.callTool({
            name: 'jmxq_getGrammar',
            arguments: { bcInstance: 'Unknown' },
        });
        assert.equal(invalidTargetResult.isError, true);
        assert.match((invalidTargetResult.content[0] as { text: string }).text, /use an enabled Instance exactly/);
    } finally {
        await client.close();
        await server.close();
    }
});
test('JMX-QUERY error envelopes become MCP tool errors and are audited as errors', async t => {
    const logDirectory = mkdtempSync(path.join(tmpdir(), 'jmxquery-tool-errors-'));
    t.after(() => rmSync(logDirectory, { recursive: true, force: true }));
    const logService = new LogService(logDirectory, 30, 1000);
    const instance = createInstance('Production', true, 'Cronus');
    const responses: Record<string, unknown> = {
        DescribeExecutionContext: { result: { companies: ['Cronus'] } },
        ExecuteScript: { error: { code: 'JMXQ_Error', message: 'FILTER: Expected quoted field name.' } },
        SearchTables: { result: { tables: [] } },
    };
    const clientFactory = {
        listInstances: () => [instance],
        resolveEnabledInstance: () => ({
            instance,
            client: { callAction: async (_service: string, action: string) => responses[action] },
        }),
    } as unknown as BcClientFactory;

    const failed = await executeTool('jmxq_executeScript', {
        bcInstance: 'Production',
        executionContextCode: 'ALL',
        executionCompany: 'Cronus',
        script: 'FROM Customer AS c | FILTER c.Name = \'x\'',
    }, clientFactory, logService);
    assert.equal(failed.isError, true);
    assert.equal(failed.content[0].text, 'Error: FILTER: Expected quoted field name. (JMXQ_Error)');

    const succeeded = await executeTool('jmxq_searchTables', {
        bcInstance: 'Production',
        executionContextCode: 'ALL',
        searchPattern: '*cust*',
    }, clientFactory, logService);
    assert.equal(succeeded.isError, undefined);

    const records = await logService.query();
    const scriptRecord = records.find(record => record.tool === 'jmxq_executeScript');
    assert.equal(scriptRecord?.status, 'error');
    assert.equal(scriptRecord?.errorType, 'JmxqError');
    assert.equal(records.find(record => record.tool === 'jmxq_searchTables')?.status, 'success');
});

test('simulate routes jmxq_executeScript to the dry-run action and rejects non-boolean values', async () => {
    const instance = createInstance('Production', true, 'Cronus');
    const calledActions: string[] = [];
    const clientFactory = {
        listInstances: () => [instance],
        resolveEnabledInstance: () => ({
            instance,
            client: {
                callAction: async (_service: string, action: string) => {
                    calledActions.push(action);
                    return action === 'DescribeExecutionContext' ? { result: { companies: ['Cronus'] } } : { result: [] };
                },
            },
        }),
    } as unknown as BcClientFactory;
    const logService = { record: async () => undefined } as unknown as LogService;
    const run = (simulate?: unknown) => executeTool('jmxq_executeScript', {
        bcInstance: 'Production',
        executionContextCode: 'ALL',
        executionCompany: 'Cronus',
        script: 'DELETE #18 AS c | FILTER c."No." = \'X\'',
        ...(simulate === undefined ? {} : { simulate }),
    }, clientFactory, logService);

    assert.equal((await run(true)).isError, undefined);
    assert.equal(calledActions.at(-1), 'SimulateScript');

    assert.equal((await run()).isError, undefined);
    assert.equal(calledActions.at(-1), 'ExecuteScript');

    assert.equal((await run(false)).isError, undefined);
    assert.equal(calledActions.at(-1), 'ExecuteScript');

    // A string must not silently turn the requested dry run into a real run.
    const before = calledActions.filter(action => action !== 'DescribeExecutionContext').length;
    const invalid = await run('true');
    assert.equal(invalid.isError, true);
    assert.equal(calledActions.filter(action => action !== 'DescribeExecutionContext').length, before);
});

test('the MCP server reports the version from package.json', async () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+/);
    assert.equal(SERVER_VERSION, packageJson.version);
});

const currentApiInfo = { extensionVersion: '1.0.3.3', apiLevel: 1, capabilities: ['apiInfo', 'simulateScript', 'optionValues'] };

/** Runs a dry run against a mocked extension and returns the tool result and the called actions. */
const runSimulateAgainst = async (extension: { simulateFails: boolean; simulateError?: string; apiInfo?: unknown }, simulate = true) => {
    const instance = createInstance('Production', true, 'Cronus');
    const calledActions: string[] = [];
    const clientFactory = {
        listInstances: () => [instance],
        resolveEnabledInstance: () => ({
            instance,
            client: {
                callAction: async (_service: string, action: string) => {
                    calledActions.push(action);
                    if (action === 'DescribeExecutionContext') return { result: { companies: ['Cronus'] } };
                    if (action === 'SimulateScript' && extension.simulateFails) {
                        throw new Error(extension.simulateError ?? 'BC API Error (404) [requestId=1] {"error":{"code":"BadRequest_NotFound"}}');
                    }
                    if (action === 'GetApiInfo') {
                        if (!extension.apiInfo) throw new Error('BC API Error (404) [requestId=2] not found');
                        return { result: extension.apiInfo };
                    }
                    return { result: [] };
                },
            },
        }),
    } as unknown as BcClientFactory;
    const logService = { record: async () => undefined } as unknown as LogService;
    const result = await executeTool('jmxq_executeScript', {
        bcInstance: 'Production',
        executionContextCode: 'ALL',
        executionCompany: 'Cronus',
        script: 'DELETE #18 AS c | FILTER c."No." = \'X\'',
        ...(simulate ? { simulate: true } : {}),
    }, clientFactory, logService);
    return { result, calledActions };
};

test('a failed dry run is explained when the extension is too old', async () => {
    // Extension before 1.0.3.3: no GetApiInfo, the version is unknown.
    const old = await runSimulateAgainst({ simulateFails: true });
    assert.equal(old.result.isError, true);
    assert.match(old.result.content[0].text, /older than 1\.0\.3\.3/);
    assert.match(old.result.content[0].text, /Nothing was executed/);
    assert.match(old.result.content[0].text, /BC API Error \(404\)/);

    // Extension that reports its capabilities, without the dry run.
    const withoutCapability = await runSimulateAgainst({
        simulateFails: true,
        apiInfo: { extensionVersion: '9.9.9.9', apiLevel: 1, capabilities: ['apiInfo'] },
    });
    assert.equal(withoutCapability.result.isError, true);
    assert.match(withoutCapability.result.content[0].text, /extension 9\.9\.9\.9, which does not support dry run/);

    // The extension supports the dry run: the failure has another cause and stays unchanged.
    const otherCause = await runSimulateAgainst({ simulateFails: true, apiInfo: currentApiInfo });
    assert.match(otherCause.result.content[0].text, /^Error: BC API Error \(404\)/);
});

test('successful runs never ask the extension for its API info', async () => {
    const dryRun = await runSimulateAgainst({ simulateFails: false, apiInfo: currentApiInfo });
    assert.equal(dryRun.result.isError, undefined);
    assert.deepEqual(dryRun.calledActions, ['DescribeExecutionContext', 'SimulateScript']);

    // SSO instances report the missing action in another form (localized PowerShell text).
    const sso = await runSimulateAgainst({
        simulateFails: true,
        simulateError: 'BC SSO Error [requestId=1]: Invoke-RestMethod : Der Remoteserver hat einen Fehler zurückgegeben: (404) Nicht gefunden.',
    });
    assert.match(sso.result.content[0].text, /older than 1\.0\.3\.3/);

    // Any other failure of a dry run is passed on unchanged, without a second call.
    const timeout = await runSimulateAgainst({ simulateFails: true, simulateError: 'BC API Error (500) [requestId=1] boom' });
    assert.equal(timeout.result.content[0].text, 'Error: BC API Error (500) [requestId=1] boom');
    assert.deepEqual(timeout.calledActions, ['DescribeExecutionContext', 'SimulateScript']);

    const realRun = await runSimulateAgainst({ simulateFails: true }, false);
    assert.equal(realRun.result.isError, undefined);
    assert.deepEqual(realRun.calledActions, ['DescribeExecutionContext', 'ExecuteScript']);
});

test('compatibility is derived from the capabilities the extension reports', async () => {
    assert.equal(describeCompatibility(currentApiInfo).status, 'ok');

    const unknown = describeCompatibility(undefined);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.extensionVersion, undefined);

    const outdated = describeCompatibility({ extensionVersion: '1.0.3.3', apiLevel: 1, capabilities: ['apiInfo'] });
    assert.equal(outdated.status, 'extensionOutdated');
    assert.deepEqual(outdated.missingFeatures, ['dry run (simulate)']);

    assert.equal(describeCompatibility({ ...currentApiInfo, apiLevel: 2 }).status, 'serverOutdated');

    // A failing or malformed GetApiInfo call means "older extension", never an exception.
    const failing = { callAction: async () => { throw new Error('BC API Error (404)'); } };
    assert.equal(await fetchApiInfo(failing, 'Cronus'), undefined);
    const malformed = { callAction: async () => ({ error: { code: 'JMXQ_Error', message: 'x' } }) };
    assert.equal(await fetchApiInfo(malformed, 'Cronus'), undefined);
    const current = { callAction: async () => ({ result: currentApiInfo }) };
    assert.deepEqual(await fetchApiInfo(current, 'Cronus'), currentApiInfo);
});
