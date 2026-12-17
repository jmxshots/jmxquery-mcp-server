/**
 * Compatibility between this server and the JMX-QUERY extension of a Business Central instance.
 *
 * The extension reports what it can do (JMXQ_ApiInfoService.GetApiInfo, since extension 1.0.3.3).
 * This server checks capabilities, never version numbers; the version is only displayed.
 *
 * Rules when the API between server and extension changes:
 * - A server function that needs something new in the extension gets an entry in
 *   FEATURE_CAPABILITIES, and the extension lists the same capability in GetApiInfo.
 * - SUPPORTED_API_LEVEL is only raised together with the extension's apiLevel, when an existing
 *   action changes incompatibly.
 * - Nothing is checked before a normal call and nothing is cached: the check runs in the Admin
 *   technical-company test and after a failed call of a version-dependent function.
 */

/** The extension apiLevel this server was built for. */
export const SUPPORTED_API_LEVEL = 1;

export interface FeatureRequirement {
    /** Capability name reported by the extension. */
    capability: string;
    /** First extension version that has it, for messages only. */
    since: string;
    /** How the function is called in messages. */
    label: string;
}

/** Server functions that need a capability of the extension. */
export const FEATURE_CAPABILITIES = {
    simulate: { capability: 'simulateScript', since: '1.0.3.2', label: 'dry run (simulate)' },
} as const satisfies Record<string, FeatureRequirement>;

export type FeatureName = keyof typeof FEATURE_CAPABILITIES;

/** First extension version with GetApiInfo. */
export const API_INFO_SINCE = '1.0.3.3';

export interface ApiInfo {
    extensionVersion: string;
    apiLevel: number;
    capabilities: string[];
}

export type CompatibilityStatus = 'ok' | 'extensionOutdated' | 'serverOutdated' | 'unknown';

export interface Compatibility {
    status: CompatibilityStatus;
    /** Undefined when the extension is too old to report it. */
    extensionVersion?: string;
    apiLevel?: number;
    /** Labels of server functions the extension does not support. */
    missingFeatures: string[];
    message: string;
}

interface ActionClient {
    callAction(serviceName: string, actionName: string, company: string | undefined, payload: Record<string, any>): Promise<any>;
}

/**
 * Reads the API info of the extension. Returns undefined when the extension does not answer the
 * call in the expected form, which is the case for extensions before 1.0.3.3.
 */
export async function fetchApiInfo(client: ActionClient, company: string | undefined): Promise<ApiInfo | undefined> {
    let response: unknown;
    try {
        response = await client.callAction('JMXQ_ApiInfoService', 'GetApiInfo', company, {});
    } catch {
        return undefined;
    }
    if (!response || typeof response !== 'object') return undefined;
    const result = (response as { result?: unknown }).result;
    if (!result || typeof result !== 'object') return undefined;
    const { extensionVersion, apiLevel, capabilities } = result as Record<string, unknown>;
    if (typeof extensionVersion !== 'string' || typeof apiLevel !== 'number' || !Array.isArray(capabilities)) return undefined;
    return {
        extensionVersion,
        apiLevel,
        capabilities: capabilities.filter((capability): capability is string => typeof capability === 'string'),
    };
}

export function supportsFeature(info: ApiInfo, feature: FeatureName): boolean {
    return info.capabilities.includes(FEATURE_CAPABILITIES[feature].capability);
}

const describeFeature = (requirement: FeatureRequirement): string => `${requirement.label}, needs ${requirement.since} or later`;

export function describeCompatibility(info: ApiInfo | undefined): Compatibility {
    const requirements: FeatureRequirement[] = Object.values(FEATURE_CAPABILITIES);

    if (!info) {
        return {
            status: 'unknown',
            missingFeatures: [],
            message: `The JMX-QUERY extension does not report its version, so it is older than ${API_INFO_SINCE}. `
                + `These functions may be unavailable: ${requirements.map(describeFeature).join('; ')}.`,
        };
    }

    const base = { extensionVersion: info.extensionVersion, apiLevel: info.apiLevel };
    if (info.apiLevel > SUPPORTED_API_LEVEL) {
        return {
            ...base,
            status: 'serverOutdated',
            missingFeatures: [],
            message: `JMX-QUERY extension ${info.extensionVersion} uses API level ${info.apiLevel}, this server supports level ${SUPPORTED_API_LEVEL}. Update the MCP server.`,
        };
    }

    const missing = requirements.filter(requirement => !info.capabilities.includes(requirement.capability));
    if (info.apiLevel < SUPPORTED_API_LEVEL || missing.length > 0) {
        const reason = missing.length > 0
            ? `does not support: ${missing.map(describeFeature).join('; ')}`
            : `uses API level ${info.apiLevel}, this server needs level ${SUPPORTED_API_LEVEL}`;
        return {
            ...base,
            status: 'extensionOutdated',
            missingFeatures: missing.map(requirement => requirement.label),
            message: `JMX-QUERY extension ${info.extensionVersion} ${reason}. Update the extension.`,
        };
    }

    return {
        ...base,
        status: 'ok',
        missingFeatures: [],
        message: `JMX-QUERY extension ${info.extensionVersion} is compatible with this server.`,
    };
}

/**
 * Explains a failed call of a version-dependent function. Returns undefined when the extension
 * supports the function, so the original error stands.
 */
export function explainMissingFeature(info: ApiInfo | undefined, feature: FeatureName, instanceName: string): string | undefined {
    const requirement = FEATURE_CAPABILITIES[feature];
    if (info && supportsFeature(info, feature)) return undefined;
    if (info) {
        return `Instance '${instanceName}' runs JMX-QUERY extension ${info.extensionVersion}, which does not support ${requirement.label}. `
            + `It needs ${requirement.since} or later. Nothing was executed.`;
    }
    return `Instance '${instanceName}' runs a JMX-QUERY extension older than ${API_INFO_SINCE}, which probably does not support ${requirement.label}. `
        + `It needs ${requirement.since} or later. Nothing was executed.`;
}
