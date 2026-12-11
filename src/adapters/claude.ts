import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AdapterEvent,
  AgentAdapter,
  AgentSession,
  SessionInput,
  TurnFailure,
  TurnResult,
  UserQuestion,
} from '../types.ts';
import { openJsonl } from './process.ts';

/**
 * Options accepted in the agent spec (`options`):
 * - permissionMode: value for --permission-mode (e.g. "acceptEdits", "plan").
 * - allowedTools: extra tools pre-approved besides the relay's tools.
 * - isolated: true to ignore the user's own MCP servers (--strict-mcp-config).
 * - extraArgs: raw CLI arguments appended last.
 */
export interface ClaudeOptions {
  permissionMode?: string;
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
  private readonly command: string;
  private readonly baseArgs: string[];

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
    if (input.sessionId) args.push('--resume', input.sessionId);
    args.push(...(options.extraArgs ?? []));

    interface Turn {
      onEvent: (event: AdapterEvent) => void;
      finish: (result: TurnResult) => void;
      interrupting: boolean;
    }
    let turn: Turn | undefined;
    let sessionId = input.sessionId;
    let alive = true;
    /** The CLI reports the cost of the whole process; turns get the difference. */
    let totalCost = 0;
    let nextRequest = 1;
    /** Latest quota report of the CLI. */
    let rateLimit: { status?: string; resetsAt?: number } | undefined;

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
          rate_limit_info?: { status?: string; resetsAt?: number };
        };

        if (line.type === 'rate_limit_event') {
          rateLimit = line.rate_limit_info;
          return;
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
          const costUsd =
            line.total_cost_usd === undefined ? undefined : line.total_cost_usd - totalCost;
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
              : (line.result ??
                line.errors?.join('; ') ??
                `turn ended without an answer (${line.subtype ?? 'unknown'})`),
            isError,
            failure,
            interrupted: interrupted || undefined,
            costUsd,
          });
        }
      },
    });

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
          turn = { onEvent, finish, interrupting: false };
          child.write({
            type: 'user',
            message: { role: 'user', content: [{ type: 'text', text: prompt }] },
          });
        });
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
