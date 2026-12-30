#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseCli } from "./cli.js";
import { graphReader, operation, queries } from "./graph.js";
import { queryGraph } from "./index.js";
import { openProject, ProjectError } from "./project.js";
const descriptions = {
    show: "Show the full indexed flowchart for symbol (exact name or {section,flowId,stepId?}). A step opens its implementation when available.",
    links: "Trace the shortest directed path from one symbol to another, including intermediate steps and labeled edges. Use exact names or graph locations for from and to.",
    edges: "List all incoming and outgoing edges for a symbol. Use a name or {section,flowId} for workflow boundaries, or include stepId for a specific node.",
    search_nodes: "Search flow names, labels and source filenames. Start with section '' for the overview. Use targetSection to search a linked section.",
    get_callers: "Find indexed callers of a logic flow or incoming relationships of a step.",
    get_callees: "Find direct calls, step implementations or outgoing relationships.",
    get_related_workflows: "Find inferred workflows overlapping this source location.",
    get_dependency_path: "Find a directed path between stepId and to in one dependency or trace flow.",
    get_source_context: "Inspect the selected step and neighboring source-linked labels, not file contents.",
    change_impact: "Check what your current source changes affect: changed methods/functions, their callers, and reachable user action traces.",
};
async function start() {
    const { directory, buildDir } = parseCli(process.argv.slice(2));
    const project = await openProject(directory, buildDir);
    const server = new McpServer({ name: "decodegraph", version: "0.1.0" });
    for (const name of operation.options) {
        server.registerTool(name, {
            description: descriptions[name], inputSchema: queries[name],
            annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
        }, async (input) => {
            try {
                const snapshot = await project(undefined, undefined, "", "mcp");
                const reader = graphReader(async (section) => section ? project(snapshot.revision, undefined, section, "mcp") : snapshot);
                const result = await queryGraph(reader, name, input);
                return { content: [{ type: "text", text: JSON.stringify({ revision: snapshot.revision, ...result }) }] };
            }
            catch (error) {
                return { isError: true, content: [{ type: "text", text: error instanceof ProjectError
                                ? error.message : "Could not read the graph. Verify the query and project." }] };
            }
        });
    }
    await server.connect(new StdioServerTransport());
}
start().catch(() => {
    console.error("Unable to open decodegraph MCP. Specify a readable project directory.");
    process.exitCode = 1;
});
