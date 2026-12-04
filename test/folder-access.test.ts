import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildGrants,
    buildIcaclsArguments,
    parseCurrentUser,
    parseServiceAccount,
    restrictFolderAccess,
    SERVICE_ID,
    toPrincipal,
} from '../scripts/folder-access.js';

const currentUser = { name: 'contoso\\dev', sid: 'S-1-5-21-1-2-3-1001' };

test('parseCurrentUser reads name and SID from whoami CSV output', () => {
    assert.deepEqual(parseCurrentUser('"contoso\\dev","S-1-5-21-1-2-3-1001"\r\n'), currentUser);
    assert.throws(() => parseCurrentUser('Zugriff verweigert'), /Unable to determine the current Windows account/);
});

test('parseServiceAccount reads SERVICE_START_NAME from sc.exe qc output', () => {
    const output = [
        '[SC] QueryServiceConfig ERFOLG',
        'SERVICE_NAME: jmxquerymcpserver.exe',
        '        BINARY_PATH_NAME   : C:\\app\\daemon\\jmxquerymcpserver.exe',
        '        SERVICE_START_NAME : CONTOSO\\svc-jmxq',
    ].join('\r\n');
    assert.equal(parseServiceAccount(output), 'CONTOSO\\svc-jmxq');
    assert.equal(parseServiceAccount('no such line'), undefined);
});

test('toPrincipal maps well-known service accounts to SIDs and resolves local accounts', () => {
    assert.equal(toPrincipal('LocalSystem'), '*S-1-5-18');
    assert.equal(toPrincipal('NT AUTHORITY\\LocalService'), '*S-1-5-19');
    assert.equal(toPrincipal('NT AUTHORITY\\NetworkService'), '*S-1-5-20');
    assert.equal(toPrincipal('.\\svc-jmxq', 'BC-HOST'), 'BC-HOST\\svc-jmxq');
    assert.equal(toPrincipal('CONTOSO\\gmsa-jmxq$'), 'CONTOSO\\gmsa-jmxq$');
});

test('buildGrants keeps SYSTEM, Administrators, the current account, and a dedicated service account only', () => {
    assert.deepEqual(buildGrants({ currentUser }).map(grant => `${grant.principal}:${grant.rights}`), [
        '*S-1-5-18:F',
        '*S-1-5-32-544:F',
        '*S-1-5-21-1-2-3-1001:F',
    ]);
    // LocalSystem is already covered by SYSTEM.
    assert.equal(buildGrants({ currentUser, serviceAccount: 'LocalSystem' }).length, 3);
    assert.deepEqual(buildGrants({ currentUser, serviceAccount: 'CONTOSO\\svc-jmxq' }).at(-1), {
        principal: 'CONTOSO\\svc-jmxq',
        rights: 'M',
        label: 'CONTOSO\\svc-jmxq (service account)',
    });
    // Running the installation as SYSTEM does not add a duplicate entry.
    assert.equal(buildGrants({ currentUser: { name: 'nt authority\\system', sid: 'S-1-5-18' } }).length, 2);
});

test('buildIcaclsArguments removes inherited permissions and grants inheritable rights', () => {
    assert.deepEqual(buildIcaclsArguments('C:\\jmxq', buildGrants({ currentUser })), [
        'C:\\jmxq',
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
        '*S-1-5-21-1-2-3-1001:(OI)(CI)F',
    ]);
});

const fakeReader = (responses: Record<string, { status: number; output: string }>, calls: string[][]) =>
    (command: string, args: string[]) => {
        calls.push([command, ...args]);
        return responses[command] ?? { status: 0, output: '' };
    };

test('restrictFolderAccess grants the installing account and the configured service account', () => {
    const calls: string[][] = [];
    const messages: string[] = [];
    restrictFolderAccess({
        rootDirectory: 'C:\\jmxq',
        logger: message => messages.push(message),
        readCommand: fakeReader({
            'whoami.exe': { status: 0, output: '"contoso\\dev","S-1-5-21-1-2-3-1001"' },
            'sc.exe': { status: 0, output: '        SERVICE_START_NAME : NT AUTHORITY\\LocalService' },
        }, calls),
    });

    assert.deepEqual(calls[1], ['sc.exe', 'qc', SERVICE_ID]);
    assert.deepEqual(calls[2], ['icacls.exe', 'C:\\jmxq', '/inheritance:r', '/grant:r',
        '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-21-1-2-3-1001:(OI)(CI)F', '*S-1-5-19:(OI)(CI)M']);
    assert.deepEqual(messages, ['Folder access restricted to SYSTEM, Administrators, contoso\\dev, NT AUTHORITY\\LocalService (service account).']);
});

test('restrictFolderAccess works before the service exists and reports icacls failures', () => {
    const calls: string[][] = [];
    const responses = {
        'whoami.exe': { status: 0, output: '"contoso\\dev","S-1-5-21-1-2-3-1001"' },
        'sc.exe': { status: 1060, output: 'The specified service does not exist as an installed service.' },
    };
    const grants = restrictFolderAccess({ rootDirectory: 'C:\\jmxq', logger: () => {}, readCommand: fakeReader(responses, calls) });
    assert.equal(grants.length, 3);

    assert.throws(() => restrictFolderAccess({
        rootDirectory: 'C:\\jmxq',
        logger: () => {},
        readCommand: fakeReader({ ...responses, 'icacls.exe': { status: 5, output: 'Access is denied.' } }, []),
    }), /Restricting access to C:\\jmxq failed: Access is denied\.[\s\S]*--skip-acl/);
});
