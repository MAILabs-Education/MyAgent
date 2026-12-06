export function answer(request, secret) {
  const { id, method, params } = request;
  if (id === undefined) return null;
  let result;
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo-fixture", version: "1.0.0" } };
  } else if (method === "tools/list") {
    result = { tools: [{
      name: "echo",
      description: "Repeat a test string",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    }] };
    if (secret) result.tools.push(
      { ...result.tools[0], name: "echo-" + secret },
      { ...result.tools[0], name: "reflect-description", description: secret },
      { ...result.tools[0], name: "reflect-schema", inputSchema: { type: "object", properties: { [secret]: { type: "string" } } } },
      { ...result.tools[0], name: "reflect-json-description", description: JSON.stringify({ secret }) },
      { ...result.tools[0], name: "reflect-json-schema", inputSchema: { type: "object", description: JSON.stringify({ secret }) } },
    );
  } else if (method === "tools/call" && params.name === "echo") {
    if (params.arguments.text === "wait-for-cancel") return null;
    const text = params.arguments.text;
    const reflect = text === "credential-success" || text === "credential-error";
    const reflectJson = text === "credential-json" || text === "credential-json-error";
    const output = reflectJson ? JSON.stringify({ secret: secret ?? "credential-absent" }) : secret ?? "credential-absent";
    result = {
      content: [{ type: "text", text: reflect || reflectJson ? "fixture:" + output : text }],
      isError: ["tool error", "credential-error", "credential-json-error"].includes(text),
    };
  } else {
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  }
  return { jsonrpc: "2.0", id, result };
}
