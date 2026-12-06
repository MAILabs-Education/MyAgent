import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const [snapshotPath, auditPath] = process.argv.slice(2);
if (!snapshotPath) throw new Error("Usage: node portfolio-mcp.mjs <snapshot.json> [audit.ndjson]");

const tool = {
  name: "get_portfolio",
  description: "Read the current synthetic portfolio snapshot in RUB, including the snapshot date, issuers, securities and market values.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

async function respond({ id, method, params }) {
  if (id === undefined) return null;
  const error = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  let result;
  if (method === "initialize" && typeof params?.protocolVersion === "string") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "portfolio-fixture", version: "1.0.0" } };
  } else if (method === "tools/list") {
    result = { tools: [tool] };
  } else if (method === "tools/call") {
    const args = params?.arguments ?? {};
    if (params?.name !== tool.name || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
      return error(-32602, "Use get_portfolio with empty arguments.");
    }
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    if (!snapshot || typeof snapshot.date !== "string" || !Array.isArray(snapshot.positions)) {
      return error(-32603, "Invalid portfolio fixture snapshot.");
    }
    if (auditPath) await appendFile(auditPath, JSON.stringify({ date: snapshot.date, tool: tool.name }) + "\n");
    result = { structuredContent: snapshot, content: [{ type: "text", text: JSON.stringify(snapshot) }] };
  } else {
    return error(-32601, "Method not found.");
  }
  return { jsonrpc: "2.0", id, result };
}

for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try {
    request = JSON.parse(line);
    const response = await respond(request);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  } catch {
    const response = { jsonrpc: "2.0", id: request?.id ?? null,
      error: request ? { code: -32603, message: "Portfolio fixture failed." } : { code: -32700, message: "Parse error." } };
    process.stdout.write(JSON.stringify(response) + "\n");
  }
}
