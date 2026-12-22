import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { AgentModel, ScheduleRecord, TaskRecord } from './types.ts';

/** What an agent asks for with `delegate`. */
export interface DelegateRequest {
  task: string;
  /** An agent it may contact; without it, a child agent is created for the task. */
  agent?: string;
  /** Of the child: its name, role and model. */
  name?: string;
  role?: string;
  model?: string;
  /** Of the child: the name of another adapter the host has, to run it on instead of the caller's CLI. */
  adapter?: string;
  /** A JSON Schema the result must fit: the task's turn hands it with `submit_output`. */
  outputSchema?: unknown;
}

/** What one session of an agent can do through the bridge. */
export interface BridgeCaller {
  /** The tools of this server the caller does without: they are not listed, and a call to one is refused. */
  denied(): string[];
  peers(): Array<{ name: string; role: string; busy: boolean }>;
  ask(agent: string, message: string): Promise<string>;
  send(agent: string, message: string): void;
  /** The catalog of the caller's own CLI, as the engine has it; no `models` when it has none. */
  models(): { adapter: string; models?: AgentModel[] };
  delegate(request: DelegateRequest): { taskId: number; agent: string };
  /** A task this agent delegated. */
  taskStatus(taskId: number): TaskRecord;
  /** Stops a task this agent delegated; resolves with it as it ended. */
  taskCancel(taskId: number): Promise<TaskRecord>;
  /**
   * Asks the user for a value only they have. Resolves with what the agent is
   * told (where the file that holds it is); rejects with why not.
   */
  requestSecret(label: string, reason: string): Promise<string>;
  /** Hands the structured output of the turn; returns what the agent is told, throws with what does not fit. */
  submitOutput(json: string): string;
  /** Sets a message for this agent itself, once: in `inSeconds`, or at `at` (ISO 8601). */
  scheduleMessage(request: ScheduleRequest): ScheduleRecord;
  /** The schedules this agent set for itself and that are still there. */
  listSchedules(): ScheduleRecord[];
  /** Takes back one of those; returns it as it is then. */
  cancelSchedule(scheduleId: number): ScheduleRecord;
}

/** What `delegate` tells the agent besides the ids: the result comes by itself. */
export const DELEGATED_NEXT =
  'The result comes to you by itself, in a message of kind task_result, when the task ends. Do not poll task_status or wait for it: go on with your other work, and end your turn when none is left.';

/** What an agent asks with `schedule_message`. */
export interface ScheduleRequest {
  text: string;
  inSeconds?: number;
  at?: string;
}

/** What `schedule_message` tells the agent besides the id. */
export const SCHEDULED_NEXT =
  'The text comes back to you by itself, as a new message of kind scheduled, when it is due. Do not wait for it: end your turn when nothing else is left.';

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
  const made = new McpServer({ name: 'relay', version: '0.1.0' });
  // Read once per request (a server is made for each): what the agent does without is not there to list or call.
  const denied = new Set(caller.denied());
  const server = {
    registerTool: ((name: string, ...rest: unknown[]) => {
      const tool = (made.registerTool as (...args: unknown[]) => { remove(): void })(name, ...rest);
      if (denied.has(name)) tool.remove();
      return tool;
    }) as typeof made.registerTool,
  };
  // Strict: an argument a tool does not know is refused, never dropped (an agent must not believe it was taken).
  const target = z
    .object({
      agent: z.string().describe('Name of the agent to contact'),
      message: z.string().describe('Full message; include all the context the agent needs'),
    })
    .strict();

  server.registerTool(
    'list_agents',
    { description: 'List the agents you can contact, with their roles.', inputSchema: z.object({}).strict() },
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

  server.registerTool(
    'delegate',
    {
      description:
        'Hand a task to another agent and go on at once. Without agent, a helper agent of your own is created for it (same CLI and directory as you; it talks only to you). The result comes back by itself as a message of kind task_result; do not poll for it.',
      inputSchema: z
        .object({
          task: z.string().describe('The whole task, with all the context the agent needs'),
          agent: z.string().optional().describe('An agent you can contact; omit it to create a helper'),
          name: z.string().optional().describe('Name of the helper to create'),
          role: z.string().optional().describe('Role of the helper to create'),
          model: z.string().optional().describe('Model of the helper to create; default yours'),
          adapter: z
            .string()
            .optional()
            .describe('Another CLI to run the helper on, by the name your instructions give; only when they say you may. Then give no model unless you know one of that CLI'),
          // Taken as it came: the engine checks it whole (a record type here would drop keys such as "__proto__").
          outputSchema: z
            .unknown()
            .optional()
            .describe('A JSON Schema (an object) the result must fit; the task then ends with a structured output'),
        })
        .strict(),
    },
    async (request) => {
      try {
        const { taskId, agent } = caller.delegate(request);
        return text(JSON.stringify({ taskId, agent, next: DELEGATED_NEXT }, null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  const task = z.object({ taskId: z.number().int().describe('Id that delegate returned') }).strict();

  server.registerTool(
    'task_status',
    { description: 'The state of a task you delegated: running, or how it ended and its result.', inputSchema: task },
    async ({ taskId }) => {
      try {
        return text(JSON.stringify(caller.taskStatus(taskId), null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'task_cancel',
    {
      description:
        'Stop a task you delegated, and whatever its turn delegated in turn. Returns the task as it ended (it may have ended otherwise first).',
      inputSchema: task,
    },
    async ({ taskId }) => {
      try {
        return text(JSON.stringify(await caller.taskCancel(taskId), null, 2));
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
      inputSchema: z
        .object({
          label: z.string().describe('Short name of the value, e.g. "GitHub token"'),
          reason: z.string().describe('Why you need it and what you will do with it'),
        })
        .strict(),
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
      inputSchema: z.object({ json: z.string().describe('The result, as JSON text') }).strict(),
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

  server.registerTool(
    'schedule_message',
    {
      description:
        'Have a message come back to you later, as a new message (kind scheduled): "wake me up later". Give inSeconds or at, not both. Only for yourself, and once.',
      inputSchema: z
        .object({
          text: z.string().describe('What you want to read then: what to do, with the context you will need'),
          inSeconds: z.number().int().optional().describe('In how many seconds'),
          at: z.string().optional().describe('At what instant, in ISO 8601 (e.g. 2030-01-31T09:00:00Z)'),
        })
        .strict(),
    },
    async (request) => {
      try {
        const schedule = caller.scheduleMessage(request);
        return text(
          JSON.stringify({ scheduleId: schedule.id, at: new Date(schedule.nextRunAt ?? 0).toISOString(), next: SCHEDULED_NEXT }, null, 2),
        );
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'list_schedules',
    { description: 'The messages you scheduled for yourself (schedule_message) that are still there.', inputSchema: z.object({}).strict() },
    async () => {
      try {
        return text(JSON.stringify(caller.listSchedules(), null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    'cancel_schedule',
    {
      description: 'Take back a message you scheduled for yourself: it will not come.',
      inputSchema: z.object({ scheduleId: z.number().int().describe('Id that schedule_message returned') }).strict(),
    },
    async ({ scheduleId }) => {
      try {
        return text(JSON.stringify(caller.cancelSchedule(scheduleId), null, 2));
      } catch (error) {
        return text(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  return made;
}

/**
 * Loopback-only MCP endpoint, one URL per session of an agent: /mcp/<secret>.
 * The secret is the session's own; `resolve` gives nothing once it is revoked.
 */
/** How long closing waits for the answers under way to go out (a refusal of the engine's own end among them). */
const DRAIN_MS = 1_000;

export async function startBridge(resolve: (secret: string) => BridgeCaller | undefined): Promise<Bridge> {
  /** Requests whose answer has not gone out. */
  const inflight = new Set<import('node:http').ServerResponse>();
  let drained: (() => void) | undefined;
  const http = createServer(async (req, res) => {
    inflight.add(res);
    res.on('close', () => {
      inflight.delete(res);
      if (inflight.size === 0) drained?.();
    });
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
    // The answers under way go out first (a tool that failed because the engine is ending says so), then
    // whatever is left open is cut; the wait is bounded and leaves no timer behind.
    close: async () => {
      const closed = new Promise<void>((res) => http.close(() => res()));
      http.closeIdleConnections();
      if (inflight.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          new Promise<void>((res) => (drained = res)),
          new Promise<void>((res) => (timer = setTimeout(res, DRAIN_MS))),
        ]);
        clearTimeout(timer);
      }
      http.closeAllConnections();
      await closed;
    },
  };
}
