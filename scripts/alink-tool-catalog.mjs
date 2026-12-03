import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function writeAlinkToolCatalog(root, dist) {
  const require = createRequire(join(root, "package.json"));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/server");
  const [{ createModernMcpServerAdapter }, { registerLiteTools }, { registerLiteAgentTool },
    { registerNativeDocumentTools }, { registerSystemProcessTool }] = await Promise.all([
    "mcp-modern-server", "tool-surfaces/lite", "tool-surfaces/lite-agent",
    "tool-surfaces/native-documents", "tool-surfaces/terminal-sessions",
  ].map(name => import(pathToFileURL(join(dist, name + ".js")).href)));
  const { server, registrationTarget } = createModernMcpServerAdapter({ name: "alink-tool-catalog", version: "1" });
  // Only list definitions. None of the registered handlers run during packaging.
  const context = { server: registrationTarget, config: {}, processSessions: {} };
  registerLiteTools(context);
  registerLiteAgentTool(context, {});
  registerNativeDocumentTools(context, undefined, undefined);
  registerSystemProcessTool(registrationTarget);
  const [edge, core] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "alink-build", version: "1" });
  try {
    await server.connect(core);
    await client.connect(edge);
    const { tools } = await client.listTools();
    const select = name => {
      const tool = tools.find(tool => tool.name === name);
      if (!tool) throw new Error("Missing Alink tool registration: " + name);
      // Preserve the public Go output schemas from existing hybrid packages.
      if (name === "system_processes" || name === "document_tool") delete tool.outputSchema?.additionalProperties;
      return tool;
    };
    const catalog = {
      agent: select("agent_task"),
      mutation: ["write", "apply_patch"].map(select),
      command: ["exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "system_processes"].map(select),
      document: [select("document_tool")],
    };
    await writeFile(join(dist, "alink-tool-catalog.json"), JSON.stringify(catalog) + "\n");
  } finally {
    try { await client.close(); } finally { await server.close(); }
  }
}
