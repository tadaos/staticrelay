import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

/** What one session of an agent can do through the bridge. */
export interface BridgeCaller {
  peers(): Array<{ name: string; role: string; busy: boolean }>;
  ask(agent: string, message: string): Promise<string>;
  send(agent: string, message: string): void;
  /**
   * Asks the user for a value only they have. Resolves with what the agent is
   * told (where the file that holds it is); rejects with why not.
   */
  requestSecret(label: string, reason: string): Promise<string>;
  /** Hands the structured output of the turn; returns what the agent is told, throws with what does not fit. */
  submitOutput(json: string): string;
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
    'request_secret',
    {
      description:
        'Ask the user for a value only they have (a token, a password). You never see the value: the result is the path of a file that holds it, readable only inside a command (for example --password-file <path> or "$(cat <path>)"). Never print, echo or copy its content. The file is deleted when your turn ends. The user may refuse.',
      inputSchema: {
        label: z.string().describe('Short name of the value, e.g. "GitHub token"'),
        reason: z.string().describe('Why you need it and what you will do with it'),
      },
    },
    async ({ label, reason }) => {
      try {
        return text(await caller.requestSecret(label, reason));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'submit_output',
    {
      description:
        'Hand the structured result of this turn, when the message you are answering asks for one: a JSON string that fits the JSON Schema the message shows. A refusal says what did not fit; fix it and call again. A later valid call replaces the earlier one.',
      inputSchema: { json: z.string().describe('The result, as JSON text') },
      // It changes nothing outside the engine: a CLI in plan mode lets it through as it does a read.
      annotations: { readOnlyHint: true },
    },
    async ({ json }) => {
      try {
        return text(caller.submitOutput(json));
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
