import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { InstanceAccess } from '../instances/clientFactory.js';
import { LogService } from '../logging/logService.js';
import { executeTool, toolDefinitions } from './tools.js';
import { SERVER_VERSION } from '../version.js';

export const MCP_WORKFLOW_INSTRUCTIONS = `JMX-QUERY workflow:
1. Call jmxq_listInstances before the first Business Central action.
2. Use only entries from enabledInstances. If exactly one instance is enabled, use it automatically. If multiple instances are enabled, ask the user which one to use.
    If no instance is enabled, tell the user to configure and enable an Instance with a technical company in the Admin GUI.
3. Send the exact bcInstance value with every Business Central tool call. Do not retain an implicit active target between calls.
4. For unknown tables, call jmxq_searchTables and then jmxq_describeTableFields before composing a script.
5. Before jmxq_executeScript, call jmxq_describeExecutionContext and use an exact executionCompany from its returned companies list.
6. For unfamiliar or complex JMX-QUERY syntax, call jmxq_getGrammar or jmxq_getExamples before jmxq_executeScript.
7. jmxq_executeScript may contain INSERT, MODIFY, DELETE, or RUN CODEUNIT operations that change Business Central data. Treat it as potentially mutating and clearly communicate that risk.
8. Before a larger or unfamiliar INSERT, MODIFY, or DELETE, run the same script with simulate set to true. It reports conversion, permission, and limit errors and the affected record count without writing.
9. Option and Enum values: prefer the member name from optionValues in jmxq_describeTableFields. A number is the ordinal, not the list position.`;

export function createMcpServer(clientFactory: InstanceAccess, logService: LogService) {
    const mcpServer = new Server(
        {
            name: 'jmxq-mcp-server',
            version: SERVER_VERSION,
        },
        {
            capabilities: {
                tools: {},
            },
            instructions: MCP_WORKFLOW_INSTRUCTIONS,
        }
    );

    // Register Tools
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: toolDefinitions,
        };
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
        const result = await executeTool(
            request.params.name,
            (request.params.arguments || {}) as Record<string, unknown>,
            clientFactory,
            logService,
        );
        return result.isError
            ? { content: result.content, isError: true }
            : { content: result.content, structuredContent: result.structuredContent };
    });

    return mcpServer;
}
