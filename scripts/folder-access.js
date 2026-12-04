import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';

/** Service id that node-windows derives from the service name "JMX-QUERY MCP Server". */
export const SERVICE_ID = 'jmxquerymcpserver.exe';

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';

// Service accounts are configured with English names even on localized Windows, while
// icacls resolves names in the system language. Well-known accounts are therefore mapped to SIDs.
const WELL_KNOWN_ACCOUNTS = new Map([
    ['localsystem', SYSTEM_SID],
    ['nt authority\\system', SYSTEM_SID],
    ['nt authority\\localservice', 'S-1-5-19'],
    ['nt authority\\local service', 'S-1-5-19'],
    ['nt authority\\networkservice', 'S-1-5-20'],
    ['nt authority\\network service', 'S-1-5-20'],
]);

/** Runs a command and captures its output. */
export const readCommand = (command, args) => {
    const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
    return {
        status: result.error ? null : result.status,
        output: result.error ? result.error.message : `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
    };
};

/** Parses `whoami /user /fo csv /nh`, for example "domain\user","S-1-5-21-...". */
export const parseCurrentUser = (output) => {
    const match = /^"([^"]+)","(S-1-[0-9-]+)"/m.exec(output);
    if (!match) throw new Error(`Unable to determine the current Windows account: ${output}`);
    return { name: match[1], sid: match[2] };
};

/** Returns the account in `sc.exe qc` output, or undefined when it shows none. */
export const parseServiceAccount = (output) => /SERVICE_START_NAME\s*:\s*(.+)$/m.exec(output)?.[1].trim() || undefined;

/** Converts an account name into an icacls principal: *SID for well-known accounts, otherwise the name. */
export const toPrincipal = (account, machineName = hostname()) => {
    const wellKnownSid = WELL_KNOWN_ACCOUNTS.get(account.toLowerCase());
    if (wellKnownSid) return `*${wellKnownSid}`;
    return account.startsWith('.\\') ? `${machineName}\\${account.slice(2)}` : account;
};

/**
 * Access the installation folder keeps: SYSTEM, Administrators, and the account running the
 * installation get full control; a dedicated service account gets modify rights so that it
 * can write data/ and logs/. Every other account, in particular Users and Authenticated Users,
 * loses access.
 */
export const buildGrants = ({ currentUser, serviceAccount, machineName }) => {
    const grants = [
        { principal: `*${SYSTEM_SID}`, rights: 'F', label: 'SYSTEM' },
        { principal: `*${ADMINISTRATORS_SID}`, rights: 'F', label: 'Administrators' },
        { principal: `*${currentUser.sid}`, rights: 'F', label: currentUser.name },
    ];
    if (serviceAccount) {
        const principal = toPrincipal(serviceAccount, machineName);
        if (!grants.some(grant => grant.principal.toLowerCase() === principal.toLowerCase())) {
            grants.push({ principal, rights: 'M', label: `${serviceAccount} (service account)` });
        }
    }
    return grants.filter((grant, index) => grants.findIndex(other => other.principal === grant.principal) === index);
};

/** icacls arguments that replace the inherited permissions of the folder with the grants. */
export const buildIcaclsArguments = (rootDirectory, grants) => [
    rootDirectory,
    '/inheritance:r',
    '/grant:r',
    ...grants.map(({ principal, rights }) => `${principal}:(OI)(CI)${rights}`),
];

/**
 * Restricts the installation folder to the accounts in buildGrants. Files and subfolders
 * inherit the new permissions, so .env, data/, logs/, and the code in build/ are protected
 * together. The owner is not changed. Undo with: icacls <folder> /reset /T
 */
export const restrictFolderAccess = ({
    rootDirectory,
    readCommand: reader = readCommand,
    logger = console.log,
    machineName = hostname(),
}) => {
    const whoami = reader('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
    if (whoami.status !== 0) throw new Error(`Unable to determine the current Windows account: ${whoami.output}`);
    const currentUser = parseCurrentUser(whoami.output);

    // When the service is not installed yet, sc.exe fails and it will run as LocalSystem.
    const service = reader('sc.exe', ['qc', SERVICE_ID]);
    const serviceAccount = service.status === 0 ? parseServiceAccount(service.output) : undefined;

    const grants = buildGrants({ currentUser, serviceAccount, machineName });
    const result = reader('icacls.exe', buildIcaclsArguments(rootDirectory, grants));
    if (result.status !== 0) {
        throw new Error(`Restricting access to ${rootDirectory} failed: ${result.output}\nFix the cause or rerun with --skip-acl to keep the current permissions.`);
    }
    logger(`Folder access restricted to ${grants.map(grant => grant.label).join(', ')}.`);
    return grants;
};
