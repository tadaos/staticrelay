import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AdapterEvent, AgentAdapter, SessionInput, TurnResult } from '../src/types.ts';

/** What a tool of the engine's MCP server answered. */
export interface ToolAnswer {
  text: string;
  isError: boolean;
}

/** Calls a tool of the engine's MCP server at `url`, as an agent's CLI would. */
export async function callTool(url: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const client = new Client({ name: 'test', version: '0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError === true };
  } finally {
    await client.close().catch(() => {});
  }
}

export interface TurnContext {
  prompt: string;
  input: SessionInput;
  onEvent: (event: AdapterEvent) => void;
  /** Calls a tool of the engine's MCP server for this session. */
  tool: (name: string, args: Record<string, unknown>) => Promise<ToolAnswer>;
}

/**
 * An adapter whose turns run `script`, which may call the engine's tools as the
 * agent. An interrupt or a close ends the turn at once; a script that throws fails it.
 */
export function bridged(script: (turn: TurnContext) => Promise<TurnResult>, capabilities: AgentAdapter['capabilities'] = {}) {
  const opened: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities,
    open(input) {
      opened.push(input);
      let alive = true;
      let stop: ((result: TurnResult) => void) | undefined;
      return {
        get alive() {
          return alive;
        },
        runTurn: (prompt, onEvent) =>
          new Promise<TurnResult>((resolve) => {
            stop = resolve;
            onEvent({ type: 'session', sessionId: 's-1' });
            const tool = (name: string, args: Record<string, unknown>) => callTool(input.mcp.url, name, args);
            script({ prompt, input, onEvent, tool }).then(resolve, (error: unknown) =>
              resolve({ text: error instanceof Error ? error.message : String(error), isError: true }),
            );
          }),
        steer: async () => true,
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => {
          alive = false;
          stop?.({ text: 'closed', isError: true });
        },
      };
    },
  };
  return { adapter, opened };
}

/** Resolves once `check` holds, looking again every few milliseconds. */
export async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
