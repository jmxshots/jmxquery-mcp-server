import { BcClient } from '../bcClient.js';
import { invalidateOAuthToken } from '../utils/oauthProvider.js';
import { secretsEqual } from '../utils/secureCompare.js';
export const FULL_ACCESS = { kind: 'all' };
/**
 * Resolves which Instances a bearer token may use, or null when the request must be rejected.
 * The global key sees every Instance; an Instance's own key sees only that Instance. Without a
 * global key the server stays open, except for Instances that have their own key.
 */
export const resolveMcpAccessScope = (token, globalKey, registry) => {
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
export const sameAccessScope = (left, right) => left.kind === right.kind
    && (left.kind !== 'instance' || (right.kind === 'instance' && left.instanceId === right.instanceId));
const scopeAllows = (scope, instance) => {
    switch (scope.kind) {
        case 'all':
            return true;
        case 'unprotected':
            return !instance.hasMcpApiKey;
        case 'instance':
            return instance.id === scope.instanceId;
    }
};
export class BcClientFactory {
    registry;
    clients = new Map();
    constructor(registry) {
        this.registry = registry;
    }
    listInstances() {
        return this.registry.listPublicInstances();
    }
    resolveEnabledInstance(instanceName) {
        const instance = this.registry.getEnabledInstance(instanceName);
        return { client: this.getClient(instance), instance };
    }
    forScope(scope) {
        if (scope.kind === 'all') {
            return this;
        }
        return {
            listInstances: () => this.listInstances().filter(instance => scopeAllows(scope, instance)),
            resolveEnabledInstance: (instanceName) => {
                // Hidden Instances are reported as missing so their existence is not revealed.
                const visible = this.listInstances().some(instance => instance.name === instanceName && scopeAllows(scope, instance));
                if (!visible) {
                    throw new Error(`Instance '${instanceName}' was not found.`);
                }
                return this.resolveEnabledInstance(instanceName);
            },
        };
    }
    getClient(instance) {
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
