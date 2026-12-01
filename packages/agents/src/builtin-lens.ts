import { mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ExtensionFactory, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BuiltinLensInput } from "./builtin-protocol.js";

export const BUILTIN_LENS_TOOL = "aicr_read_structure";
const LENS_READ_TOOLS = new Set(["read_symbol", "read_enclosing"]);
const MAX_RESULT_CHARS = 8_000;

export function restrictBuiltinLens(result: LoadExtensionsResult, path: string): LoadExtensionsResult {
  const extension = result.extensions.find(entry => entry.path === path);
  if (extension) {
    for (const [name, tool] of extension.tools) {
      if (LENS_READ_TOOLS.has(name)) {
        tool.definition = { ...tool.definition, exposure: "codemode" };
      } else {
        extension.tools.delete(name);
      }
    }
  }
  return result;
}

export async function prepareBuiltinLens(input: BuiltinLensInput, agentDir: string): Promise<ExtensionFactory> {
  if (!isAbsolute(input.root) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(input.revision) || !input.paths.length || input.paths.length > 48) {
    throw new Error("Invalid pi-lens snapshot.");
  }
  const paths = new Set(input.paths);
  if (paths.size !== input.paths.length || input.paths.some(path => path.includes("\\") || path.includes(":") ||
    path.split("/").some(segment => !segment || segment.startsWith(".")))) throw new Error("Invalid pi-lens snapshot paths.");
  const root = await realpath(input.root);
  const config = join(agentDir, "pi-lens.json");
  await mkdir(agentDir, { recursive: true });
  await writeFile(config, JSON.stringify({
    contextInjection: { enabled: false },
    startup: { mode: "minimal", scans: { enabled: false } },
    format: { enabled: false },
    autofix: { enabled: false },
    actionableWarnings: { enabled: false, autoFix: { enabled: false } },
    lsp: { enabled: false },
    tests: { enabled: false },
    readGuard: { enabled: false },
    tools: {
      lazy: false,
      ast_grep_search: { enabled: false }, ast_grep_replace: { enabled: false }, ast_grep_outline: { enabled: false },
      lsp_navigation: { enabled: false }, lens_diagnostic_mark: { enabled: false }, lens_diagnostics: { enabled: false },
      symbol_search: { enabled: false }, module_report: { enabled: false }, project_report: { enabled: false },
      effective_config: { enabled: false },
    },
  }));
  process.env.PI_LENS_CONFIG_PATH = config;
  process.env.PI_LENS_HOME = join(agentDir, "pi-lens-home");
  process.env.PILENS_DATA_DIR = join(agentDir, "pi-lens-cache");
  process.env.PI_LENS_NO_CONTEXT_INJECTION = "1";
  process.env.PI_LENS_DISABLE_TOOL_INSTALL = "1";
  process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";

  return pi => {
    const authorizedCalls = new Map<string, string>();
    pi.on("tool_call", event => {
      if (event.toolName === "ast_grep_replace") return { block: true, reason: "AICR source navigation is read-only." };
      if (LENS_READ_TOOLS.has(event.toolName) &&
        (!event.parentToolCallId || !("path" in event.input) || authorizedCalls.get(event.parentToolCallId) !== event.input.path)) {
        return { block: true, reason: "Use aicr_read_structure to read the pinned review snapshot." };
      }
    });
    pi.registerTool({
      name: BUILTIN_LENS_TOOL,
      label: "Read pinned source structure",
      description: "Read a named symbol or the smallest structure around a line of a changed source file at the review head. Uses repository-relative paths. Use AICR context tools for other source.",
      parameters: Type.Object({
        path: Type.String({ maxLength: 512 }),
        symbol: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        line: Type.Optional(Type.Integer({ minimum: 1 })),
      }, { additionalProperties: false }),
      async execute(id, args, signal, _onUpdate, ctx) {
        if ((args.line === undefined) === (args.symbol === undefined)) {
          return { content: [{ type: "text", text: "Supply exactly one of line or symbol." }], details: {} };
        }
        const file = paths.has(args.path) ? join(root, args.path) : undefined;
        if (!file || await realpath(file).catch(() => undefined) !== file) {
          return { content: [{ type: "text", text: "File is outside the pinned source projection. Use AICR context tools." }], details: {} };
        }
        signal?.throwIfAborted();
        authorizedCalls.set(id, file);
        try {
          const result = args.line !== undefined
            ? await ctx.executeTool("read_enclosing", { path: file, line: args.line, maxLines: 80, onOversize: "slice" })
            : await ctx.executeTool("read_symbol", { path: file, symbol: args.symbol });
          const body = result.result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
          const text = body.length <= MAX_RESULT_CHARS ? body :
            `${body.slice(0, MAX_RESULT_CHARS)}\n[Source excerpt truncated. Use AICR context tools to read the remaining lines.]`;
          return {
            content: [{ type: "text", text: `Revision ${input.revision}, file ${args.path}\n\n${text}` }],
            details: {},
            isError: result.isError,
          };
        } finally { authorizedCalls.delete(id); }
      },
    });
  };
}
