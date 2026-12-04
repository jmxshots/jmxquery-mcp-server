import { BcClient } from '../bcClient.js';
import { invalidateOAuthToken } from '../utils/oauthProvider.js';
import { BcInstanceConfig, PublicInstance } from './model.js';
import { EncryptedInstanceRegistry } from './registry.js';
import { secretsEqual } from '../utils/secureCompare.js';

interface CachedClient {
    revision: string;
    client: BcClient;
}

export interface ResolvedBcInstanceClient {
    client: BcClient;
    instance: BcInstanceConfig;
}

/**
 * Which Instances an MCP connection may use:
 * - all: the global JMXQ_MCPAPI_KEY, stdio, and the Admin GUI.
 * - unprotected: no global key is configured and no Instance key was presented;
 *   Instances that have their own MCP API key stay hidden.
 * - instance: an Instance's own MCP API key was presented; only that Instance is visible.
 */
export type McpAccessScope =
    | { kind: 'all' }
    | { kind: 'unprotected' }
    | { kind: 'instance'; instanceId: string };

export const FULL_ACCESS: McpAccessScope = { kind: 'all' };

/**
 * Resolves which Instances a bearer token may use, or null when the request must be rejected.
 * The global key sees every Instance; an Instance's own key sees only that Instance. Without a
 * global key the server stays open, except for Instances that have their own key.
 */
export const resolveMcpAccessScope = (
    token: string | undefined,
    globalKey: string | undefined,
    registry: Pick<EncryptedInstanceRegistry, 'findInstanceByMcpApiKey'>,
): McpAccessScope | null => {
    const configuredGlobalKey = globalKey?.trim();
    if (configuredGlobalKey && secretsEqual(token, configuredGlobalKey)) {
        return FULL_ACCESS;
    }

    const instance = registry.findInstanceByMcpApiKey(token);
    if (instance) {
        return { kind: 'instance', instanceId: instance.id };
    }

    return configuredGlobalKey ? null : { kind: 'unprotected' };
};

export const sameAccessScope =(left: McpAccessScope, right: McpAccessScope): boolean =>
    left.kind === right.kind
    && (left.kind !== 'instance' || (right.kind === 'instance' && left.instanceId === right.instanceId));

const scopeAllows = (scope: McpAccessScope, instance: PublicInstance): boolean => {
    switch (scope.kind) {
        case 'all':
            return true;
        case 'unprotected':
            return !instance.hasMcpApiKey;
        case 'instance':
            return instance.id === scope.instanceId;
    }
};

/** The Instance operations MCP tools need, restricted to what the caller may see. */
export interface InstanceAccess {
    listInstances(): PublicInstance[];
    resolveEnabledInstance(instanceName: string): ResolvedBcInstanceClient;
}

export class BcClientFactory implements InstanceAccess {
    private readonly clients = new Map<string, CachedClient>();

    constructor(private readonly registry: EncryptedInstanceRegistry) {}

    listInstances(): PublicInstance[] {
        return this.registry.listPublicInstances();
    }

    resolveEnabledInstance(instanceName: string): ResolvedBcInstanceClient {
        const instance = this.registry.getEnabledInstance(instanceName);
        return { client: this.getClient(instance), instance };
    }

    forScope(scope: McpAccessScope): InstanceAccess {
        if (scope.kind === 'all') {
            return this;
        }
        return {
            listInstances: () => this.listInstances().filter(instance => scopeAllows(scope, instance)),
            resolveEnabledInstance: (instanceName: string) => {
                // Hidden Instances are reported as missing so their existence is not revealed.
                const visible = this.listInstances().some(instance => instance.name === instanceName && scopeAllows(scope, instance));
                if (!visible) {
                    throw new Error(`Instance '${instanceName}' was not found.`);
                }
                return this.resolveEnabledInstance(instanceName);
            },
        };
    }

    private getClient(instance: BcInstanceConfig): BcClient {
        const revision = instance.updatedAt;
        const cached = this.clients.get(instance.id);

        if (!cached || cached.revision !== revision) {
            if (cached) {
                invalidateOAuthToken(instance.id);
            }

            const client = new BcClient(instance);
            this.clients.set(instance.id, { revision, client });
            return client;
        }

        return cached.client;
    }
}
