import { readFileSync } from 'node:fs';

/**
 * The server version. package.json is the single source: this module sits one level below the
 * project root both as src/version.ts and as build/version.js, so the relative path is the same.
 */
function readServerVersion(): string {
    try {
        const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
        if (typeof packageJson.version === 'string' && packageJson.version.trim()) return packageJson.version.trim();
    } catch {
        // A missing or unreadable package.json must not stop the server from starting.
    }
    return 'unknown';
}

export const SERVER_VERSION = readServerVersion();
