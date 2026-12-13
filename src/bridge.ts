import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { AgentModel } from './types.ts';

/** What one session of an agent can do through the bridge. */
export interface BridgeCaller {
  peers(): Array<{ name: string; role: string; busy: boolean }>;
  ask(agent: string, message: string): Promise<string>;
  send(agent: string, message: string): void;
  /** The catalog of the caller's own CLI, as the engine has it; no `models` when it has none. */
  models(): { adapter: string; models?: AgentModel[] };
}

export interface Bridge {
  /** The URL of the session that holds `secret`. */
  urlFor(secret: string): string;
  close(): Promise<void>;
}

const text = (value: string, isError = false) => ({
  content: [{ type: 'text' as const, text: value }],
  isError,
});

/** The tools one session of an agent sees. The caller is fixed by the URL, not by the model. */
function serverFor(caller: BridgeCaller): McpServer {
  const server = new McpServer({ name: 'relay', version: '0.1.0' });
  const target = {
    agent: z.string().describe('Name of the agent to contact'),
    message: z.string().describe('Full message; include all the context the agent needs'),
  };

  server.registerTool(
    'list_agents',
    { description: 'List the agents you can contact, with their roles.', inputSchema: {} },
    async () => {
      try {
        return text(JSON.stringify(caller.peers(), null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'ask',
    {
      description:
        'Send a message to another agent and wait for its answer. Blocks until the agent finishes its turn; the result is its final message.',
      inputSchema: target,
    },
    async ({ agent, message }) => {
      try {
        return text(await caller.ask(agent, message));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'send',
    {
      description:
        'Send a message to another agent without waiting. Returns as soon as the message is queued.',
      inputSchema: target,
    },
    async ({ agent, message }) => {
      try {
        caller.send(agent, message);
        return text(`queued for ${agent}`);
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'list_models',
    {
      description:
        "List the models your own CLI offers, as last known: the id to give as an agent's model, and the efforts each takes. Does not start anything.",
      // It takes nothing: an argument (another adapter, say) is refused, not ignored.
      inputSchema: z.object({}).strict(),
    },
    async () => {
      try {
        const { adapter, models } = caller.models();
        if (!models) return text(`No catalog of models is known yet for the "${adapter}" CLI.`);
        return text(JSON.stringify({ adapter, models }, null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  return server;
}

/**
 * Loopback-only MCP endpoint, one URL per session of an agent: /mcp/<secret>.
 * The secret is the session's own; `resolve` gives nothing once it is revoked.
 */
export async function startBridge(resolve: (secret: string) => BridgeCaller | undefined): Promise<Bridge> {
  const http = createServer(async (req, res) => {
    const [, root, secret, extra] = (req.url ?? '').split('?')[0]!.split('/');
    const caller = root === 'mcp' && secret && extra === undefined ? resolve(secret) : undefined;
    if (!caller) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no session to delete.
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const server = serverFor(caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    }
  });
  // An `ask` stays open for as long as the other agent works.
  http.requestTimeout = 0;
  http.timeout = 0;

  await new Promise<void>((res, rej) => {
    http.once('error', rej);
    http.listen(0, '127.0.0.1', res);
  });
  const { port } = http.address() as AddressInfo;

  return {
    urlFor: (secret) => `http://127.0.0.1:${port}/mcp/${secret}`,
    close: () =>
      new Promise((res) => {
        http.closeAllConnections();
        http.close(() => res());
      }),
  };
}
