import { readFile } from "node:fs/promises";
import { z } from "../prototype/tool-search-tools-mcp/node_modules/zod/index.js";
import { McpServer } from "../prototype/tool-search-tools-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { StdioServerTransport } from "../prototype/tool-search-tools-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js";
import { Client } from "../prototype/tool-search-tools-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../prototype/tool-search-tools-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const configuration = JSON.parse(await readFile(process.argv[2], "utf8"));
const domain = process.argv[3];
const servers = domain === "hub_all" ? Object.keys(configuration.mcpServers) : [domain];
const clients = await Promise.all(servers.map(async name => {
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(new StdioClientTransport(configuration.mcpServers[name]));
    return client;
}));

function form(node, root) {
    let result;
    if (node.$ref) {
        result = form(root.$defs[node.$ref.split("/").at(-1)], root);
    } else if (node.oneOf) {
        result = z.union(node.oneOf.map(item => form(item, root)));
    } else if (node.const !== undefined) {
        result = z.literal(node.const);
    } else if (node.enum) {
        result = z.enum(node.enum);
    } else if (node.type === "object") {
        const required = node.required ?? [];
        result = z.object(Object.fromEntries(Object.entries(node.properties).map(([key, value]) => {
            const field = form(value, root);
            return [key, required.includes(key) ? field : field.optional()];
        }))).strict();
    } else if (node.type === "array") {
        result = z.array(form(node.items, root));
        if (node.minItems !== undefined) result = result.min(node.minItems);
        if (node.maxItems !== undefined) result = result.max(node.maxItems);
    } else if (node.type === "string") {
        result = z.string();
        if (node.minLength !== undefined) result = result.min(node.minLength);
        if (node.maxLength !== undefined) result = result.max(node.maxLength);
        if (node.pattern) result = result.regex(new RegExp(node.pattern));
    } else if (node.type === "number" || node.type === "integer") {
        result = z.number();
        if (node.type === "integer") result = result.int();
        if (node.minimum !== undefined) result = result.min(node.minimum);
        if (node.maximum !== undefined) result = result.max(node.maximum);
        if (node.multipleOf !== undefined) result = result.multipleOf(node.multipleOf);
    } else if (node.type === "boolean") {
        result = z.boolean();
    } else {
        throw new Error("Unsupported local input contract");
    }
    return node.description ? result.describe(node.description) : result;
}

const server = new McpServer({ name: domain, version: "1.0.0" });
for (const downstream of clients) {
    let cursor;
    do {
        const page = await downstream.listTools({ cursor });
        for (const tool of page.tools) {
            server.registerTool(tool.name.replace(".", "_"), {
                description: tool.description,
                inputSchema: form(tool.inputSchema, tool.inputSchema).shape,
                annotations: tool.annotations,
            }, args => downstream.callTool({ name: tool.name, arguments: args }));
        }
        cursor = page.nextCursor;
    } while (cursor);
}
server.server.onclose = () => { for (const client of clients) void client.close(); };
process.stdin.once("end", () => { void server.close(); });
await server.connect(new StdioServerTransport());
