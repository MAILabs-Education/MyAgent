import { createHash } from "node:crypto";
import { z } from "zod";
import type { ProjectTool } from "../../agent/index.js";
import { createProjectFiles, ProjectFileError, type PreparedProjectEdit, type ProjectRoot } from "./project-files.js";

const path = z.string().min(1).max(1024).describe("A relative path inside the selected project folder.");
const listInput = z.strictObject({ path: path.optional() });
const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(160).describe("Literal case-insensitive text to find."), path: path.optional(),
});
const readInput = z.strictObject({
  path,
  start: z.number().int().min(1).max(262_144).optional().describe("First line, starting at 1."),
  count: z.number().int().min(1).max(200).optional().describe("Number of lines to read, up to 200."),
});
const editInput = z.strictObject({
  path,
  before: z.string().min(1).max(12_000).nullable().describe("Exact text to replace, or null to create a new file."),
  after: z.string().max(12_000).describe("Replacement text or content of the new file."),
});

export function projectTools(root: ProjectRoot, stageEdit: (edit: PreparedProjectEdit) => string): ProjectTool[] {
  const files = createProjectFiles(root);

  function tool<S extends z.ZodType>(name: ProjectTool["name"], description: string, schema: S,
    run: (input: z.output<S>, signal: AbortSignal) => ReturnType<ProjectTool["execute"]>): ProjectTool {
    const { $schema: _dialect, ...parameters } = z.toJSONSchema(schema);
    return {
      name, description, schema: parameters,
      async execute(args, signal) {
        const parsed = schema.safeParse(args);
        if (!parsed.success) return { error: "Проверьте параметры инструмента и используйте относительный путь." };
        try { return await run(parsed.data, signal); }
        catch (error) {
          signal.throwIfAborted();
          if (error instanceof ProjectFileError) return { error: error.message };
          throw error;
        }
      },
    };
  }

  return [
    tool("list", "List entries in a project folder. Use a relative directory path or omit it for the root.", listInput,
      async (input, signal) => ({ data: await files.list(input, signal) })),
    tool("search", "Find literal text in project files. Use the matching relative path and line to read the evidence.", searchInput,
      async (input, signal) => ({ data: await files.search(input, signal) })),
    tool("read", "Read a bounded line range of a text file. Cite the returned sourceId in the final answer.", readInput,
      async (input, signal) => {
        const { path, start, end, text, truncated } = await files.read(input, signal);
        const snapshotId = createHash("sha256").update(JSON.stringify([root.dev, root.ino, path, start, end, text])).digest("base64url");
        return {
          data: { path, start, end, text, truncated },
          ...(text ? { source: {
            type: "document", documentId: "workspace:" + snapshotId, name: path,
            location: start === end ? `строка ${start}` : `строки ${start}–${end}`, excerpt: text,
          } } : {}),
        };
      }),
    tool("propose_edit", "Stage a file change for user approval. For existing files, use a unique exact text fragment. To create a file, use before: null and a path in an existing directory.", editInput,
      async (input, signal) => {
        const prepared = await files.prepareEdit(input, signal);
        signal.throwIfAborted();
        return { data: { id: stageEdit(prepared), path: prepared.path, status: "awaiting_approval" } };
      }),
  ];
}
