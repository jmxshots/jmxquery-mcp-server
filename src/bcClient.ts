import http from 'node:http';
import https from 'node:https';
import { request } from 'undici';
import { pino } from 'pino';
import { config } from './config.js';
import { createType1Message, createType3Message, decodeType2Message } from 'node-client-ntlm/lib/cjs/ntlm.js';
import { WindowsEventLogger } from './utils/eventLogger.js';
import { getOAuthToken } from './utils/oauthProvider.js';
import { runPowerShell } from './utils/powershell.js';
import { BcInstanceConfig } from './instances/model.js';

const logger = pino({
    level: config.LOG_LEVEL,
    transport: {
        target: 'pino-pretty',
        options: {
            colorize: true,
            ignore: 'pid,hostname',
            translateTime: 'HH:MM:ss Z',
            destination: 2, // 2 is stderr
        },
    },
});

function redactSensitiveText(input: string): string {
    if (!input) return input;

    const patterns: Array<[RegExp, string]> = [
        [/(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]'],
        [/(Authorization\s*:\s*Basic\s+)[^\s,;]+/gi, '$1[REDACTED]'],
        [/("?(?:password|client_secret|api_key|token)"?\s*[:=]\s*")([^"]+)(")/gi, '$1[REDACTED]$3'],
        [/("?(?:password|client_secret|api_key|token)"?\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]'],
    ];

    return patterns.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), input);
}

function toSafeLogPreview(input: string, maxLen = 240): string {
    const redacted = redactSensitiveText(input || '').replace(/[\r\n\t]+/g, ' ').trim();
    if (redacted.length <= maxLen) {
        return redacted;
    }
    return `${redacted.slice(0, maxLen)}...`;
}

// SSO scripts are constants. URI, request ID, and body arrive only through $JmxqInput
// (see runPowerShell), so script content and URLs can never be executed as code.
const SSO_POST_SCRIPT = `
$headers = @{ 'Accept' = 'application/json'; 'X-Request-ID' = [string]$JmxqInput.requestId }
$bodyBytes = [System.Text.Encoding]::UTF8.GetBytes([string]$JmxqInput.body)
$response = Invoke-RestMethod -Uri ([string]$JmxqInput.uri) -Method Post -Body $bodyBytes -ContentType 'application/json; charset=utf-8' -UseDefaultCredentials -UseBasicParsing -Headers $headers
if ($null -eq $response) { return '' }
$response | ConvertTo-Json -Depth 10 -Compress
`.trim();

const SSO_TEST_SCRIPT = `
$headers = @{ 'Accept' = 'application/json'; 'X-Request-ID' = [string]$JmxqInput.requestId }
$response = Invoke-WebRequest -Uri ([string]$JmxqInput.uri) -Method Get -UseDefaultCredentials -UseBasicParsing -Headers $headers -ErrorAction Stop
if ($response.StatusCode -lt 200 -or $response.StatusCode -ge 400) { throw "HTTP $($response.StatusCode)" }
`.trim();

const SSO_GET_SCRIPT = `
$headers = @{ 'Accept' = 'application/json'; 'X-Request-ID' = [string]$JmxqInput.requestId }
$response = Invoke-RestMethod -Uri ([string]$JmxqInput.uri) -Method Get -UseDefaultCredentials -UseBasicParsing -Headers $headers -ErrorAction Stop
$response | ConvertTo-Json -Depth 10 -Compress
`.trim();

const normalizeUrl = (url: string): string => url.endsWith('/') ? url : `${url}/`;

/**
 * Splits a "DOMAIN\user" logon name for NTLM. Without a domain part the library falls back to the
 * target name the server announces, which is what UPN-style ("user@domain") names need.
 */
export function splitNtlmUsername(username: string): { user: string; domain: string | undefined } {
    const separator = username.indexOf('\\');
    if (separator <= 0) {
        return { user: username, domain: undefined };
    }
    return { user: username.slice(separator + 1), domain: username.slice(0, separator) };
}

export function resolveODataBaseUrl(instance: BcInstanceConfig): string {
    if (instance.authType !== 'OAUTH') {
        return normalizeUrl(instance.baseUrl);
    }

    return `https://api.businesscentral.dynamics.com/v2.0/${instance.tenantId}/${instance.environment}/ODataV4/`;
}

function resolveCompaniesApiUrl(instance: BcInstanceConfig): string {
    const url = new URL(resolveODataBaseUrl(instance));
    const apiPath = url.pathname.replace(/\/ODataV4\/?$/i, '/api/v2.0/companies');
    if (apiPath === url.pathname) {
        throw new Error('The configured OData URL must end with ODataV4 to load companies.');
    }
    url.pathname = apiPath;
    return url.toString();
}

interface NtlmHttpResponse {
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    text: string;
}

/**
 * Sends one request over the given keep-alive agent and buffers the complete body. Chunks are
 * decoded together so multi-byte UTF-8 characters split across TCP packets stay intact, and a
 * connection that closes before the body is complete is reported instead of returning partial JSON.
 */
function sendNtlmHttp(
    url: URL,
    agent: http.Agent,
    method: string,
    headers: Record<string, string>,
    body?: string,
): Promise<NtlmHttpResponse> {
    const transport = url.protocol === 'https:' ? https : http;
    const requestHeaders = body === undefined
        ? headers
        : { ...headers, 'Content-Length': String(Buffer.byteLength(body)) };

    return new Promise((resolve, reject) => {
        const req = transport.request(url, { method, headers: requestHeaders, agent }, response => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => resolve({
                statusCode: response.statusCode ?? 0,
                headers: response.headers,
                text: Buffer.concat(chunks).toString('utf8'),
            }));
            response.on('close', () => {
                if (!response.complete) {
                    reject(new Error('Connection closed before the response body was complete.'));
                }
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

const authSchemes = (headers: http.IncomingHttpHeaders): string[] =>
    (headers['www-authenticate'] ?? '')
        .split(',')
        .map(entry => entry.trim().split(/\s+/)[0]?.toLowerCase() ?? '')
        .filter(Boolean);

const ntlmChallengeToken = (headers: http.IncomingHttpHeaders): string | undefined =>
    /(?:^|,)\s*NTLM\s+([^,\s]+)/i.exec(headers['www-authenticate'] ?? '')?.[1];

export interface BcODataCompany {
    name: string;
    displayName?: string;
}

export class BcClient {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;

    constructor(private readonly instance: BcInstanceConfig) {
        this.baseUrl = resolveODataBaseUrl(instance);
        this.timeoutMs = instance.timeoutMs;
    }

    private async requestTextWithTimeout(url: string, options: Parameters<typeof request>[1]) {
        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => {
            controller.abort(new Error(`HTTP request timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);

        try {
            const { statusCode, body } = await request(url, {
                ...(options || {}),
                signal: controller.signal,
            });
            const text = await body.text();
            return { statusCode, text };
        } finally {
            clearTimeout(timeoutHandle);
        }
    }

    /**
     * NTLM authenticates a connection, not a request, so the Type 1/Type 3 handshake has to run on
     * one keep-alive socket. Servers that only offer Basic get the same credentials as Basic auth.
     */
    private async requestNtlm(
        label: string,
        url: string,
        method: 'GET' | 'POST',
        headers: Record<string, string>,
        body?: string,
    ): Promise<{ statusCode: number; text: string }> {
        if (this.instance.authType !== 'NTLM') {
            throw new Error('NTLM request on a non-NTLM instance.');
        }
        const { user, domain } = splitNtlmUsername(this.instance.username);
        const password = this.instance.password;
        const target = new URL(url);
        const agent = target.protocol === 'https:'
            ? new https.Agent({ keepAlive: true, maxSockets: 1 })
            : new http.Agent({ keepAlive: true, maxSockets: 1 });

        try {
            const response = await this.withTimeout(label, async () => {
                const anonymous = await sendNtlmHttp(target, agent, method, headers, body);
                if (anonymous.statusCode !== 401) {
                    return anonymous;
                }
                const schemes = authSchemes(anonymous.headers);
                if (schemes.includes('ntlm')) {
                    const challenge = await sendNtlmHttp(target, agent, method, {
                        ...headers,
                        Authorization: createType1Message(undefined, domain),
                    }, body);
                    const token = challenge.statusCode === 401 ? ntlmChallengeToken(challenge.headers) : undefined;
                    if (!token) {
                        return challenge;
                    }
                    return await sendNtlmHttp(target, agent, method, {
                        ...headers,
                        Authorization: createType3Message(decodeType2Message(token), user, password, undefined, domain),
                    }, body);
                }
                if (schemes.includes('basic')) {
                    return await sendNtlmHttp(target, agent, method, {
                        ...headers,
                        Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
                    }, body);
                }
                return anonymous;
            });
            if (response.statusCode === 0) {
                throw new Error(`${label} returned no HTTP status.`);
            }
            return { statusCode: response.statusCode, text: response.text };
        } finally {
            agent.destroy();
        }
    }

    private async withTimeout<T>(label: string, fn: () => Promise<T>): Promise<T> {
        let timeoutHandle: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                fn(),
                new Promise<T>((_, reject) => {
                    timeoutHandle = setTimeout(() => reject(new Error(`${label} timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
                }),
            ]);
        } finally {
            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
            }
        }
    }

    async testConnection(): Promise<void> {
        const requestId = crypto.randomUUID();
        let statusCode = 200;

        try {
            if (this.instance.authType === 'SSO') {
                await this.testViaPowerShell(this.baseUrl, requestId);
            } else if (this.instance.authType === 'NTLM') {
                const response = await this.requestNtlm('BC NTLM connection test', this.baseUrl, 'GET', {
                    'Accept': 'application/json',
                    'X-Request-ID': requestId,
                });
                statusCode = response.statusCode;
            } else {
                const headers: Record<string, string> = {
                    'Accept': 'application/json',
                    'X-Request-ID': requestId,
                };
                if (this.instance.authType === 'OAUTH') {
                    headers.Authorization = `Bearer ${await getOAuthToken(this.instance)}`;
                } else {
                    const credentials = Buffer.from(`${this.instance.username}:${this.instance.password}`).toString('base64');
                    headers.Authorization = `Basic ${credentials}`;
                }
                const response = await this.requestTextWithTimeout(this.baseUrl, {
                    method: 'GET',
                    headers,
                });
                statusCode = response.statusCode;
            }

            if (statusCode >= 400) {
                throw new Error(`Business Central connection test failed with HTTP ${statusCode}.`);
            }

            logger.info({ authType: this.instance.authType, requestId, statusCode }, 'BC connection test completed');
        } catch (error: any) {
            logger.error({
                requestId,
                errorName: error?.name,
            }, 'BC connection test failed');
            const detail = error instanceof Error ? error.message : 'Unknown connection error.';
            throw new Error(`Business Central connection test failed: ${detail}`);
        }
    }

    async listCompanies(): Promise<BcODataCompany[]> {
        const requestId = crypto.randomUUID();
        const url = resolveCompaniesApiUrl(this.instance);
        let responseBody: string;
        let statusCode: number;

        try {
            if (this.instance.authType === 'SSO') {
                responseBody = await this.getViaPowerShell(url, requestId);
                statusCode = 200;
            } else if (this.instance.authType === 'NTLM') {
                const response = await this.requestNtlm('BC company discovery', url, 'GET', {
                    'Accept': 'application/json',
                    'X-Request-ID': requestId,
                });
                statusCode = response.statusCode;
                responseBody = response.text;
            } else {
                const headers: Record<string, string> = {
                    'Accept': 'application/json',
                    'X-Request-ID': requestId,
                };
                if (this.instance.authType === 'OAUTH') {
                    headers.Authorization = `Bearer ${await getOAuthToken(this.instance)}`;
                } else {
                    const credentials = Buffer.from(`${this.instance.username}:${this.instance.password}`).toString('base64');
                    headers.Authorization = `Basic ${credentials}`;
                }
                const response = await this.requestTextWithTimeout(url, {
                    method: 'GET',
                    headers,
                });
                statusCode = response.statusCode;
                responseBody = response.text;
            }

            if (statusCode >= 400) {
                throw new Error(`Business Central company discovery failed with HTTP ${statusCode}.`);
            }
            if (!responseBody?.trim()) {
                throw new Error(`Business Central returned an empty response (HTTP ${statusCode}).`);
            }

            const response = JSON.parse(responseBody) as { value?: unknown };
            const values: unknown[] = Array.isArray(response.value) ? response.value : [];
            return values
                .filter((company: unknown): company is Record<string, unknown> =>
                    Boolean(company) && typeof company === 'object' && typeof (company as Record<string, unknown>).name === 'string',
                )
                .map(company => ({
                    name: String(company.name).trim(),
                    ...(typeof company.displayName === 'string' && company.displayName.trim()
                        ? { displayName: company.displayName.trim() }
                        : {}),
                }))
                .filter(company => company.name.length > 0);
        } catch (error: any) {
            logger.error({ requestId, errorName: error?.name }, 'BC company discovery failed');
            const detail = error instanceof Error ? error.message : 'Unknown company discovery error.';
            throw new Error(`Business Central company discovery failed: ${detail}`);
        }
    }

    async callAction<T = any>(serviceName: string, actionName: string, company: string | undefined, payload: Record<string, any>): Promise<T> {
        const url = new URL(`${serviceName}_${actionName}`, this.baseUrl);
        if (company) {
            url.searchParams.append('company', company);
        }

        logger.debug({ url: url.toString(), authType: this.instance.authType }, 'Calling BC Action');

        const requestId = crypto.randomUUID();
        const startTime = Date.now();

        try {
            let responseBody: string;
            let statusCode: number = 200;

            if (this.instance.authType === 'SSO') {
                // Use PowerShell bridge for Integrated Windows Auth (SSO)
                responseBody = await this.callViaPowerShell(url.toString(), payload, requestId);
            } else if (this.instance.authType === 'NTLM') {
                const response = await this.requestNtlm('BC NTLM request', url.toString(), 'POST', {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-Request-ID': requestId,
                }, JSON.stringify(payload));
                statusCode = response.statusCode;
                responseBody = response.text;
            } else if (this.instance.authType === 'OAUTH') {
                // OAuth 2.0 Bearer token (SaaS / Business Central Online)
                const token = await getOAuthToken(this.instance);
                const resp = await this.requestTextWithTimeout(url.toString(), {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'Authorization': `Bearer ${token}`,
                        'X-Request-ID': requestId,
                    },
                    body: JSON.stringify(payload),
                });
                statusCode = resp.statusCode;
                responseBody = resp.text;
            } else {
                // Default: BASIC via undici
                const credentials = Buffer.from(`${this.instance.username}:${this.instance.password}`).toString('base64');
                const resp = await this.requestTextWithTimeout(url.toString(), {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'Authorization': `Basic ${credentials}`,
                        'X-Request-ID': requestId,
                    },
                    body: JSON.stringify(payload),
                });
                statusCode = resp.statusCode;
                responseBody = resp.text;
            }

            const duration = Date.now() - startTime;
            logger.debug({ service: serviceName, action: actionName, statusCode, duration, requestId }, 'BC API Call Completed');

            if (statusCode >= 400) {
                const safePreview = toSafeLogPreview(responseBody);
                logger.error({ statusCode, requestId, responseLength: responseBody?.length || 0, responsePreview: safePreview }, 'BC API Error');
                const eventLogMsg = `BC API Error (${statusCode}) [requestId=${requestId}] ${safePreview}`;
                const clientErrorMsg = `BC API Error (${statusCode}) [requestId=${requestId}] ${responseBody}`;
                WindowsEventLogger.error(eventLogMsg);
                throw new Error(clientErrorMsg);
            }

            const odataResponse = JSON.parse(responseBody);
            const rawValue = odataResponse.value ?? odataResponse;

            if (typeof rawValue === 'string') {
                try {
                    return JSON.parse(rawValue);
                } catch {
                    return rawValue as unknown as T;
                }
            }

            return rawValue;
        } catch (error: any) {
            logger.error({
                requestId,
                errorName: error?.name,
                errorMessage: toSafeLogPreview(String(error?.message || ''), 400)
            }, 'BC Client Exception');
            throw error;
        }
    }

    private async callViaPowerShell(url: string, payload: unknown, requestId: string): Promise<string> {
        try {
            return await runPowerShell(SSO_POST_SCRIPT, {
                input: { uri: url, requestId, body: JSON.stringify(payload) },
                timeoutMs: this.timeoutMs,
            });
        } catch (err: any) {
            logger.error({
                requestId,
                errorName: err?.name,
                errorMessage: toSafeLogPreview(String(err?.message || ''), 400)
            }, 'PowerShell Execution Failed');

            let message = err.message || 'Unknown PowerShell Error';

            // 1. Globally clean up PowerShell's CLI XML line breaks
            message = message.replace(/_x000D__x000A_/g, ' ');

            // 2. Strip the long "Command failed: powershell ... -EncodedCommand <base64>" prefix
            if (message.includes('-EncodedCommand')) {
                message = message.split('#< CLIXML').pop() || message;
            }

            // 3. Try to extract JSON error from CLIXML string tags <S S="Error">...</S>
            // First strip all CLIXML tags to avoid fragments breaking the JSON structure
            const cleanedMessage = message.replace(/<[^>]+>/g, '').trim();
            const jsonMatch = cleanedMessage.match(/({(?:\s|[^}]*)"error"(?:\s|[^}]*)})/);

            if (jsonMatch) {
                try {
                    const parsed = JSON.parse(jsonMatch[0]);
                    if (parsed.error?.message) {
                        message = parsed.error.message;
                        if (parsed.error.code) {
                            message += ` (${parsed.error.code})`;
                        }
                    } else if (parsed.error) {
                        message = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
                    }
                } catch {
                    // Fallback to the extracted string (cleaned)
                    message = jsonMatch[0];
                }
            } else {
                // 4. Fallback: Use the cleaned message if JSON extraction failed
                message = cleanedMessage;
            }

            if (err?.killed) {
                message = `PowerShell request timed out after ${this.timeoutMs}ms`;
            }

            if (message.includes('Authentication_InvalidCredentials') || message.includes('401')) {
                message += '\n\nHINT: If the server is running as a Windows Service, ensure the service is configured to "Log On" as a domain user with Business Central access. The default LocalSystem account cannot use SSO.';
            }

            const safeMessage = toSafeLogPreview(message, 400);
            const eventLogMsg = `BC SSO Error [requestId=${requestId}]: ${safeMessage}`;
            const clientErrorMsg = `BC SSO Error [requestId=${requestId}]: ${message}`;
            WindowsEventLogger.error(eventLogMsg);
            throw new Error(clientErrorMsg);
        }
    }

    private async testViaPowerShell(url: string, requestId: string): Promise<void> {
        try {
            await runPowerShell(SSO_TEST_SCRIPT, {
                input: { uri: url, requestId },
                timeoutMs: this.timeoutMs,
                maxBuffer: 1024 * 1024,
            });
        } catch {
            throw new Error('Business Central SSO connection test failed.');
        }
    }

    private async getViaPowerShell(url: string, requestId: string): Promise<string> {
        try {
            return await runPowerShell(SSO_GET_SCRIPT, {
                input: { uri: url, requestId },
                timeoutMs: this.timeoutMs,
            });
        } catch {
            throw new Error('Business Central SSO company discovery failed.');
        }
    }
}
