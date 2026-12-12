/**
 * WebMCP (`navigator.modelContext`): a page offers typed tools to an AI agent that runs in the browser. The API is a
 * pre-release proposal, so this file is the only place that touches it. Without support nothing happens.
 */

/** What a tool call returns: JSON as text, or an error message the agent can read. */
export interface WebMcpResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** Given to a tool's `execute`: asks the person in the page, and runs `step` only once they answered. */
export interface WebMcpAgent {
  requestUserInteraction<T>(step: () => Promise<T> | T): Promise<T>;
}

/** A tool as the page declares it. `inputSchema` is a JSON Schema object. */
export interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  execute(input: Record<string, unknown>, agent: WebMcpAgent): Promise<WebMcpResult> | WebMcpResult;
}

/** The part of `navigator.modelContext` used here. */
export interface ModelContext {
  registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal }): unknown;
  unregisterTool?(name: string): void;
}

declare global {
  interface Navigator {
    modelContext?: ModelContext;
  }
}

/** A successful result: the value as JSON text. */
export function toolResult(value: unknown): WebMcpResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/** A failed call: the message as text, flagged as an error. */
export function toolError(message: string): WebMcpResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** The tool with its `execute` wrapped so that nothing ever throws to the agent. */
function safe(tool: WebMcpTool): WebMcpTool {
  return {
    ...tool,
    async execute(input, agent) {
      try {
        return await tool.execute(input ?? {}, agent);
      } catch (err) {
        return toolError(err instanceof Error && err.message ? err.message : 'The tool failed.');
      }
    },
  };
}

/** The browser's WebMCP, or null when there is none (no window, an old browser, or the flag is off). */
export function modelContext(): ModelContext | null {
  if (typeof navigator === 'undefined') return null;
  const context = navigator.modelContext;
  return context && typeof context.registerTool === 'function' ? context : null;
}

/**
 * Registers the tools when the browser supports WebMCP; otherwise does nothing. Returns a function that
 * unregisters them (safe to call more than once). A tool the browser refuses is skipped quietly.
 */
export function registerWebMcpTools(tools: readonly WebMcpTool[]): () => void {
  const context = modelContext();
  if (!context) return () => undefined;
  const controller = new AbortController();
  const names: string[] = [];
  for (const tool of tools) {
    try {
      context.registerTool(safe(tool), { signal: controller.signal });
      names.push(tool.name);
    } catch {
      // A duplicate name or a refused tool: the others still register.
    }
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    controller.abort();
    for (const name of names) {
      try {
        context.unregisterTool?.(name);
      } catch {
        // Already gone (the signal removed it).
      }
    }
  };
}
