import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AgentAdapter,
  AgentCommand,
  AgentSession,
  SessionInput,
  TurnFailure,
  TurnResult,
  UsageWindow,
  UserQuestion,
} from '../types.ts';
import { openJsonl } from './process.ts';

/**
 * Options accepted in the agent spec (`options`):
 * - permissionMode: value for --permission-mode (e.g. "acceptEdits", "plan").
 * - effort: value for --effort (e.g. "low", "high").
 * - allowedTools: extra tools pre-approved besides the relay's tools.
 * - isolated: true to ignore the user's own MCP servers (--strict-mcp-config).
 * - extraArgs: raw CLI arguments appended last.
 */
export interface ClaudeOptions {
  permissionMode?: string;
  effort?: string;
  allowedTools?: string[];
  isolated?: boolean;
  extraArgs?: string[];
}

interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

/** A permission prompt of the CLI (`can_use_tool` control request). */
interface PermissionRequest {
  subtype?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
  /** Rules the CLI offers to add so it does not ask again. */
  permission_suggestions?: Array<Record<string, unknown>>;
}

interface ClaudeQuestion {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** A command as the CLI lists it in the answer to `initialize`. */
interface ListedCommand {
  name?: string;
  description?: string;
  argumentHint?: string;
  /** Suffix of `description` that says where the command comes from. */
  descriptionEnding?: string;
}

interface RateLimitInfo {
  status?: string;
  resetsAt?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number } | undefined>;
}

const WINDOW_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
const DESCRIPTION_LIMIT = 200;

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[])
    .map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`))
    .join('\n');
}

/**
 * Drives Claude Code headless: one `claude -p` process per session, fed one
 * user message per turn over stream-json stdin. A new process continues the
 * conversation with `--resume <session id>`.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude';
  readonly capabilities = {
    interrupt: true, // control_request "interrupt" on stdin
    approvals: true, // --permission-prompt-tool stdio
    questions: true, // AskUserQuestion comes through the permission prompt
    declineMessage: true, // the deny message reaches the model
    planMode: true, // --permission-mode plan; ExitPlanMode comes as an approval
    commands: true,
    cost: true, // total_cost_usd of the result line
    resume: true, // --resume <session id>
  } satisfies Required<AdapterCapabilities>;
  private readonly command: string;
  private readonly baseArgs: string[];
  /**
   * What the init line of an earlier process added to the command list: names
   * the CLI takes without describing, and the ones that only work in its
   * terminal. Kept so that a new process lists the same commands from the start.
   */
  private undescribed: string[] = [];
  private terminalOnly = new Set<string>();

  constructor(command = 'claude', baseArgs: string[] = []) {
    this.command = command;
    this.baseArgs = baseArgs;
  }

  open(input: SessionInput): AgentSession {
    const options = input.options as ClaudeOptions;

    // A file avoids quoting a JSON document on the command line.
    const mcpConfig = join(input.workDir, `mcp-${input.agent}.json`);
    writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { [input.mcp.name]: { type: 'http', url: input.mcp.url } } }),
    );

    const args = [
      ...this.baseArgs,
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--mcp-config', mcpConfig,
      '--allowedTools', [`mcp__${input.mcp.name}`, ...(options.allowedTools ?? [])].join(','),
      '--append-system-prompt', input.instructions,
    ];
    // Permission prompts then come to us as control requests on stdout.
    if (input.requestApproval) args.push('--permission-prompt-tool', 'stdio');
    if (options.isolated) args.push('--strict-mcp-config');
    if (input.model) args.push('--model', input.model);
    if (options.permissionMode) args.push('--permission-mode', options.permissionMode);
    if (options.effort) args.push('--effort', options.effort);
    if (input.sessionId) args.push('--resume', input.sessionId);
    args.push(...(options.extraArgs ?? []));

    interface Turn {
      onEvent: (event: AdapterEvent) => void;
      finish: (result: TurnResult) => void;
      interrupting: boolean;
      /** Last thing the agent said, for a command that ends without a result text. */
      lastText: string;
    }
    let turn: Turn | undefined;
    let sessionId = input.sessionId;
    let alive = true;
    /** The CLI reports the cost of the whole process; turns get the difference. */
    let totalCost = 0;
    let nextRequest = 1;
    /** Latest quota report of the CLI. */
    let rateLimit: RateLimitInfo | undefined;
    /** Commands the CLI described in its answer to `initialize`. */
    let described: AgentCommand[] | undefined;
    const commands = (): AgentCommand[] | undefined => {
      if (!described) return undefined;
      const known = new Set(described.map((command) => command.name));
      return [...described, ...this.undescribed.filter((name) => !known.has(name)).map((name) => ({ name }))].filter(
        (command) => !this.terminalOnly.has(command.name),
      );
    };
    const publishCommands = () => {
      const list = commands();
      if (list) input.onCommands?.(list);
    };
    /** Requests of ours the CLI answers with data. */
    const queries = new Map<string, (response: Record<string, unknown>) => void>();
    const query = (subtype: string, onAnswer: (response: Record<string, unknown>) => void) => {
      const request_id = `${subtype}-${nextRequest++}`;
      queries.set(request_id, onAnswer);
      child.write({ type: 'control_request', request_id, request: { subtype } });
    };
    const readContext = () =>
      query('get_context_usage', (usage) => {
        if (typeof usage.totalTokens !== 'number') return;
        input.onStatus?.({
          context: {
            usedTokens: usage.totalTokens,
            maxTokens: typeof usage.maxTokens === 'number' ? usage.maxTokens : undefined,
          },
        });
      });

    const settle = (result: TurnResult) => {
      const current = turn;
      turn = undefined;
      current?.finish(result);
    };

    /** What to answer to a permission prompt; also covers the tools that talk to the user. */
    const decide = async (request: PermissionRequest): Promise<Record<string, unknown>> => {
      const toolInput = request.input ?? {};
      const asking = turn;
      if (!asking) return { behavior: 'deny', message: 'No turn is running.' };

      if (request.tool_name === 'AskUserQuestion' && input.requestUserInput) {
        const questions = (toolInput.questions ?? []) as ClaudeQuestion[];
        const answers = await input.requestUserInput(
          questions.map(
            (q): UserQuestion => ({
              id: q.question,
              header: q.header,
              question: q.question,
              options: q.options ?? [],
              multiSelect: q.multiSelect || undefined,
            }),
          ),
        );
        if (!answers) return { behavior: 'deny', message: 'The user did not answer.' };
        return {
          behavior: 'allow',
          updatedInput: {
            ...toolInput,
            answers: Object.fromEntries(
              Object.entries(answers).map(([question, chosen]) => [question, chosen.join(', ')]),
            ),
          },
        };
      }

      const decision = await input.requestApproval!(request.tool_name ?? '', toolInput);
      switch (decision.type) {
        case 'accept':
          return { behavior: 'allow', updatedInput: toolInput };
        case 'acceptForSession':
          return {
            behavior: 'allow',
            updatedInput: toolInput,
            // The CLI's own idea of "do not ask again", kept to this session.
            updatedPermissions: (request.permission_suggestions ?? []).map((suggestion) => ({
              ...suggestion,
              destination: 'session',
            })),
          };
        case 'cancel':
          // The CLI ends the turn by itself; report it as interrupted.
          if (turn === asking) asking.interrupting = true;
          return { behavior: 'deny', message: 'Cancelled by the user.', interrupt: true };
        default:
          return { behavior: 'deny', message: decision.message ?? 'Denied by the user.' };
      }
    };

    const child = openJsonl({
      command: this.command,
      args,
      cwd: input.cwd,
      // An `ask` lasts as long as the other agent's whole turn.
      env: { ...process.env, MCP_TOOL_TIMEOUT: String(2 * 60 * 60_000) },
      onJson: (value) => {
        const line = value as {
          type?: string;
          subtype?: string;
          session_id?: string;
          message?: { content?: Block[] };
          result?: string;
          is_error?: boolean;
          total_cost_usd?: number;
          request_id?: string;
          request?: PermissionRequest;
          api_error_status?: number;
          errors?: string[];
          startup_failure_reason?: string;
          rate_limit_info?: RateLimitInfo;
          model?: string;
          permissionMode?: string;
          slash_commands?: string[];
          terminal_slash_commands?: string[];
          response?: { request_id?: string; subtype?: string; response?: Record<string, unknown> };
        };

        if (line.type === 'rate_limit_event') {
          rateLimit = line.rate_limit_info;
          const limits = Object.entries(rateLimit?.unifiedWindows ?? {}).flatMap(([name, window]): UsageWindow[] =>
            typeof window?.utilization === 'number'
              ? [
                  {
                    name: WINDOW_NAMES[name] ?? name,
                    usedPercent: Math.round(window.utilization * 100),
                    resetsAt: window.resetsAt ? window.resetsAt * 1000 : undefined,
                  },
                ]
              : [],
          );
          if (limits.length) input.onStatus?.({ limits });
          return;
        }

        if (line.type === 'control_response') {
          const id = line.response?.request_id ?? '';
          const onAnswer = queries.get(id);
          queries.delete(id);
          if (line.response?.subtype === 'success') onAnswer?.(line.response.response ?? {});
          return;
        }

        if (line.type === 'system') {
          if (line.subtype === 'init') {
            // Whatever the CLI takes that it did not describe is still a command.
            this.undescribed = line.slash_commands ?? [];
            this.terminalOnly = new Set(line.terminal_slash_commands ?? []);
            publishCommands();
          }
          if (line.model || line.permissionMode) {
            input.onStatus?.({
              ...(line.model ? { model: line.model } : {}),
              ...(line.permissionMode ? { permissionMode: line.permissionMode } : {}),
            });
          }
        }

        if (line.type === 'control_request') {
          const respond = (response: Record<string, unknown>) =>
            child.write({ type: 'control_response', response: { request_id: line.request_id, ...response } });
          if (line.request?.subtype !== 'can_use_tool') {
            respond({ subtype: 'error', error: `unsupported request ${line.request?.subtype}` });
            return;
          }
          decide(line.request).then(
            (response) => respond({ subtype: 'success', response }),
            (error: Error) => respond({ subtype: 'error', error: error.message }),
          );
          return;
        }

        if (line.session_id && line.session_id !== sessionId) {
          sessionId = line.session_id;
          turn?.onEvent({ type: 'session', sessionId });
        }
        if (!turn) return;

        if (line.type === 'assistant') {
          for (const block of line.message?.content ?? []) {
            if (block.type === 'text' && block.text) {
              turn.lastText = block.text;
              turn.onEvent({ type: 'text', text: block.text });
            } else if (block.type === 'tool_use') {
              turn.onEvent({
                type: 'tool_use',
                id: block.id ?? '',
                name: block.name ?? '',
                input: block.input,
              });
            }
          }
        } else if (line.type === 'user') {
          const content = line.message?.content;
          for (const block of Array.isArray(content) ? content : []) {
            if (block.type === 'tool_result') {
              turn.onEvent({
                type: 'tool_result',
                id: block.tool_use_id ?? '',
                isError: block.is_error === true,
                text: blockText(block.content),
              });
            }
          }
        } else if (line.type === 'result') {
          const isError = line.is_error === true || line.subtype !== 'success';
          // The count starts over when the CLI starts a new conversation (/clear).
          const costUsd =
            line.total_cost_usd === undefined
              ? undefined
              : line.total_cost_usd >= totalCost
                ? line.total_cost_usd - totalCost
                : line.total_cost_usd;
          totalCost = line.total_cost_usd ?? totalCost;
          // An interrupt that lost the race with a normal ending changes nothing.
          const interrupted = isError && turn.interrupting;
          const status = line.api_error_status;
          // The quota report only explains a failure that has no status of its own.
          const limited = status === 429 || (status === undefined && rateLimit?.status === 'rejected');
          const failure: TurnFailure | undefined = !isError
            ? undefined
            : line.startup_failure_reason === 'resume_target_not_found'
              ? { kind: 'transport', sessionReusable: false }
              : limited
                ? {
                    kind: 'usage_limit',
                    retryAt:
                      rateLimit?.status === 'rejected' && rateLimit.resetsAt ? rateLimit.resetsAt * 1000 : undefined,
                  }
                : status === 401 || status === 403
                  ? { kind: 'permission' }
                  : status !== undefined
                    ? { kind: 'provider' }
                    : undefined;
          settle({
            sessionId,
            text: interrupted
              ? 'interrupted'
              : line.result ||
                line.errors?.join('; ') ||
                // A command of the CLI may end with nothing to say.
                (isError ? `turn ended without an answer (${line.subtype ?? 'unknown'})` : turn.lastText),
            isError,
            failure,
            interrupted: interrupted || undefined,
            costUsd,
          });
          readContext();
        }
      },
    });
    // The answer lists the commands; the CLI gives it before the first turn.
    query('initialize', (info) => {
      described = ((info.commands ?? []) as ListedCommand[]).flatMap((command): AgentCommand[] => {
        if (!command.name) return [];
        const ending = command.descriptionEnding ?? '';
        let description = command.description ?? '';
        if (ending && description.endsWith(ending)) description = description.slice(0, -ending.length);
        if (description.length > DESCRIPTION_LIMIT) description = `${description.slice(0, DESCRIPTION_LIMIT - 1)}…`;
        return [
          {
            name: command.name,
            description: description || undefined,
            argumentHint: command.argumentHint || undefined,
          },
        ];
      });
      publishCommands();
      if (typeof info.current_permission_mode === 'string') {
        input.onStatus?.({ permissionMode: info.current_permission_mode });
      }
    });
    if (options.effort) input.onStatus?.({ effort: options.effort });

    const died = (detail: string) => {
      alive = false;
      settle({
        sessionId,
        text: detail,
        isError: true,
        failure: { kind: 'transport', sessionReusable: !/No conversation found/i.test(detail) },
      });
    };
    child.closed.then(
      ({ code, stderr }) => died(`claude exited with code ${code}. ${stderr.trim()}`.trim()),
      (error: Error) => died(`claude could not run: ${error.message}`),
    );

    return {
      get alive() {
        return alive;
      },
      runTurn(prompt, onEvent) {
        if (!alive) {
          return Promise.resolve({
            sessionId,
            text: 'claude is not running',
            isError: true,
            failure: { kind: 'transport' },
          });
        }
        return new Promise<TurnResult>((finish) => {
          turn = { onEvent, finish, interrupting: false, lastText: '' };
          child.write({
            type: 'user',
            message: { role: 'user', content: [{ type: 'text', text: prompt }] },
          });
        });
      },
      runCommand(text, onEvent) {
        const name = /^\/(\S+)/.exec(text)?.[1];
        const list = commands();
        // Until the CLI lists its commands, let it decide what the text is.
        if (!name || (list && !list.some((command) => command.name === name))) return undefined;
        // The CLI reads a command off the start of a prompt. Some end with nothing to say.
        return this.runTurn(text, onEvent).then((result) =>
          result.isError || result.text ? result : { ...result, text: `Ran /${name}.` },
        );
      },
      interrupt() {
        if (!turn || turn.interrupting) return;
        turn.interrupting = true;
        child.write({
          type: 'control_request',
          request_id: `interrupt-${nextRequest++}`,
          request: { subtype: 'interrupt' },
        });
      },
      close() {
        child.kill();
      },
    };
  }
}
