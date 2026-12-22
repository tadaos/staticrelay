import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_LIMIT, cleanModels } from '../models.ts';
import {
  RUN_MODES,
  type AdapterCapabilities,
  type AdapterEvent,
  type AgentAdapter,
  type AgentCommand,
  type AgentModel,
  type AgentSession,
  type FileChange,
  type InteractionMode,
  type ListModelsOptions,
  type RunMode,
  type SessionInput,
  type ToolDetail,
  type TurnAttachment,
  type TurnFailure,
  type TurnResult,
} from '../types.ts';
import { VERSION } from '../version.ts';
import { openJsonl, probeJsonl, type JsonlProcess } from './process.ts';

/**
 * What an ACP CLI was checked to do, by whoever wrote the profile. Each field
 * is a promise about the installed CLI: leave it out when it was not checked.
 */
export interface AcpVerified {
  /** A new process continues a conversation (`session/resume` or `session/load`). */
  resume?: true;
  /** Takes images of every type of `IMAGE_TYPES` in the prompt. */
  images?: true;
  /** Runs the commands it lists (`available_commands_update`) when a prompt starts with `/name`. */
  commands?: true;
  /** The model selector of a session lists every model of the CLI, not only those of a workspace. */
  models?: true;
  /** Answers `session/options` without a session: a passive list of models (`listModels`). */
  sessionOptions?: true;
  /** The CLI's mode id for each run mode it was checked to honor; `approval-required` is required. */
  modes?: { 'approval-required': string } & Partial<Record<RunMode, string>>;
  /** The CLI's mode id of a mode that only plans. Needs `modes`, whose ids are the way out of it. */
  planModeId?: string;
}

/** A CLI that speaks the Agent Client Protocol (v1) over stdio, as the host configured it. */
export interface AcpProfile {
  command: string;
  args?: readonly string[];
  /**
   * How long the CLI may take to answer each request that prepares a turn:
   * `initialize`, opening the session, setting its mode or model. Default 60 s.
   */
  timeoutMs?: number;
  verified?: AcpVerified;
}

/**
 * Options accepted in the agent spec (`options`):
 * - acpMode: the CLI's own id of a mode to set before the first prompt. Only
 *   without `mode` and `interaction`, which the profile's verified ids serve.
 * Nothing else: the command, its arguments and its environment are the host's.
 */
export interface AcpAgentOptions {
  acpMode?: string;
}

/** The only version of ACP this adapter speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** Names the native adapters already have. */
const RESERVED = new Set(['claude', 'codex']);

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Requests of the CLI waiting for an answer at once; more are refused. */
const MAX_INBOUND = 16;
/** Characters kept of an answer, and of one block of text. */
const TEXT_LIMIT = 1_000_000;
/** Characters kept of the output of one tool call. */
const TOOL_TEXT_LIMIT = 20_000;
/** Tool calls followed in one turn; more are ignored. */
const MAX_TOOLS = 1_000;
/** Characters of the JSON of a tool's input kept as it is; a larger one is replaced. */
const INPUT_LIMIT = 64_000;
const ID_LIMIT = 200;
/** Ids of earlier turns kept to tell late output by. */
const PAST_LIMIT = 4_096;
const COMMAND_LIMIT = 200;
const DESCRIPTION_LIMIT = 200;
/** The longest delay a Node timer keeps (2^31 - 1 ms): a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** Longest line of the CLI's output read, in bytes; a longer one ends the process. */
export const ACP_MAX_LINE_BYTES = 8 * 1024 * 1024;
/** How long a CLI that left the mode it was held to has to end its prompt after the cancel. */
const VIOLATION_GRACE_MS = 3_000;
/** Characters of the CLI's stderr that a failure quotes. */
const STDERR_SHOWN = 500;
/** The environment variable that gives the stdio bridge the private URL of the relay's MCP. */
export const MCP_URL_ENV = 'STRELAY_MCP_URL';

/**
 * The script that serves the relay's MCP over stdio to an agent that only
 * takes stdio servers: a sibling of this module's folder, of the same kind
 * (`.ts` from the sources, `.js` from `dist/`).
 */
export const MCP_STDIO_SHIM = fileURLToPath(
  new URL(`../mcp-stdio${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/** Throws, naming what is wrong, when `profile` is not a profile `name` can have. */
export function checkProfile(name: string, profile: unknown): asserts profile is AcpProfile {
  const where = `ACP profile "${name}"`;
  if (!NAME.test(name)) throw new Error(`${where}: a name has letters, digits, ".", "_" or "-", at most 64`);
  if (RESERVED.has(name)) throw new Error(`${where}: "${name}" is the name of a native adapter`);
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) throw new Error(`${where} is not an object`);
  const given = profile as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!['command', 'args', 'timeoutMs', 'verified'].includes(key)) throw new Error(`${where}: unknown field "${key}"`);
  }
  if (typeof given.command !== 'string' || !given.command.trim()) throw new Error(`${where}: "command" must be a text`);
  if (given.args !== undefined && (!Array.isArray(given.args) || given.args.some((arg) => typeof arg !== 'string'))) {
    throw new Error(`${where}: "args" must be a list of texts`);
  }
  if (given.timeoutMs !== undefined && !(Number.isInteger(given.timeoutMs) && (given.timeoutMs as number) >= 1 && (given.timeoutMs as number) <= MAX_TIMER_MS)) {
    throw new Error(`${where}: "timeoutMs" must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}`);
  }
  if (given.verified === undefined) return;
  const verified = given.verified as Record<string, unknown>;
  if (typeof verified !== 'object' || verified === null || Array.isArray(verified)) throw new Error(`${where}: "verified" is not an object`);
  for (const [key, value] of Object.entries(verified)) {
    if (['resume', 'images', 'commands', 'models', 'sessionOptions'].includes(key)) {
      if (value !== true) throw new Error(`${where}: verified.${key} is either true or absent`);
    } else if (key === 'modes') {
      const modes = value as Record<string, unknown>;
      if (typeof modes !== 'object' || modes === null || Array.isArray(modes)) throw new Error(`${where}: verified.modes is not an object`);
      for (const [mode, id] of Object.entries(modes)) {
        if (!RUN_MODES.includes(mode as RunMode)) throw new Error(`${where}: verified.modes has "${mode}", which is not a run mode`);
        if (typeof id !== 'string' || !id) throw new Error(`${where}: verified.modes.${mode} must be a mode id`);
      }
      if (typeof modes['approval-required'] !== 'string') {
        throw new Error(`${where}: verified.modes needs "approval-required", the mode every other falls back to`);
      }
    } else if (key === 'planModeId') {
      if (typeof value !== 'string' || !value) throw new Error(`${where}: verified.planModeId must be a mode id`);
      if (verified.modes === undefined) throw new Error(`${where}: verified.planModeId needs verified.modes, the way out of plan`);
    } else {
      throw new Error(`${where}: unknown field verified.${key}`);
    }
  }
}

/**
 * On Windows an npm-installed CLI is a `.cmd` shim, which only a shell can
 * start (Node refuses a `.cmd` or `.bat` without one), and a shell-started
 * process cannot be detached from the console. npm's shims run either an
 * executable or a script with node: do that directly. Undefined when `command`
 * needs nothing of this; throws for a batch file that is not such a shim.
 */
function resolveWindowsShim(command: string): { command: string; args: string[] } | undefined {
  if (process.platform !== 'win32') return undefined;
  const batch = /\.(cmd|bat)$/i;
  let shim: string | undefined;
  // Made absolute now: a session starts in the agent's directory, not in the host's.
  if (batch.test(command)) shim = resolve(command);
  else if (!isAbsolute(command) && !/[\\/]/.test(command) && !extname(command)) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (!dir) continue;
      // Found as it is, without a shell.
      if (existsSync(join(dir, `${command}.exe`)) || existsSync(join(dir, `${command}.com`))) return undefined;
      const found = ['cmd', 'bat'].map((extension) => join(dir, `${command}.${extension}`)).find((path) => existsSync(path));
      if (found) {
        shim = found;
        break;
      }
    }
  }
  // Not a batch file: spawn finds it or says it cannot.
  if (shim === undefined) return undefined;
  const fail = () =>
    new Error(
      `"${command}" is a Windows batch file that cannot be started without a shell; set the profile's "command" to the absolute path of the executable it runs`,
    );
  let text: string;
  try {
    text = readFileSync(shim, 'utf8');
  } catch {
    throw fail();
  }
  const target = /"%dp0%\\([^"]+)"\s+%\*/.exec(text)?.[1];
  if (!target) throw fail();
  const dir = dirname(shim);
  const path = join(dir, target);
  if (/\.exe$/i.test(target) && existsSync(path)) return { command: path, args: [] };
  if (/\.[cm]?js$/i.test(target) && existsSync(path)) {
    const node = join(dir, 'node.exe');
    return { command: existsSync(node) ? node : process.execPath, args: [path] };
  }
  throw fail();
}

/** A failure with what it means for the turn. */
class Failure extends Error {
  readonly failure: TurnFailure;
  constructor(message: string, failure: TurnFailure) {
    super(message);
    this.failure = failure;
  }
}

/** A JSON-RPC error the CLI answered with. */
class RpcError extends Error {
  readonly code: number;
  /** The CLI's own text, as it came: what decisions are taken on. Never shown. */
  readonly raw: string;
  /** `clean` makes the CLI's text fit to be shown: no secret, no control characters, short. */
  constructor(method: string, error: { code: number; message: string }, clean: (text: string) => string) {
    super(`${method} failed: ${clean(error.message)}`);
    this.code = error.code;
    this.raw = error.message;
  }
}

/** ACP's error codes: the agent wants a login; a resource (a session) does not exist. */
const AUTH_REQUIRED = -32000;
const RESOURCE_NOT_FOUND = -32002;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A short text of the CLI's, or undefined. */
const text = (value: unknown, limit = DESCRIPTION_LIMIT): string | undefined =>
  typeof value === 'string' && value ? (value.length > limit ? `${value.slice(0, limit - 1)}…` : value) : undefined;

/** An id the CLI gave, kept only when usable as one. */
const id = (value: unknown): string | undefined =>
  typeof value === 'string' && value && value.length <= ID_LIMIT ? value : undefined;

const append = (to: string, more: string, limit = TEXT_LIMIT) => (to.length >= limit ? to : (to + more).slice(0, limit));

/** Takes the secrets out of a text. */
function hide(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => out.split(secret).join('<relay-mcp>'), text);
}

/** What a CLI wrote (stderr, an error), fit to be quoted: no secret, no control characters, short. */
function diagnostic(text: string, secrets: readonly string[], from: 'start' | 'end' = 'end'): string {
  const clean = hide(text, secrets)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
  return from === 'end' ? clean.slice(-STDERR_SHOWN) : clean.slice(0, STDERR_SHOWN);
}

/**
 * What of the relay's MCP URL must never be shown: the URL, and the session's
 * secret in it, which a CLI may quote without the rest.
 */
function secretsOf(url: string): string[] {
  if (!url) return [];
  let token: string | undefined;
  try {
    token = new URL(url).pathname.split('/').filter(Boolean).at(-1);
  } catch {
    token = undefined;
  }
  return [url, ...(token && token.length >= 16 ? [token] : [])];
}

/** `value` with the secrets taken out of every text in it; the same object when there is none. */
function scrub<T>(value: T, secrets: readonly string[]): T {
  if (!secrets.length) return value;
  const json = JSON.stringify(value);
  if (json === undefined || !secrets.some((secret) => json.includes(secret))) return value;
  return JSON.parse(hide(json, secrets)) as T;
}

/** One choice of a selector (`configOptions`) or of the legacy `modes`/`models`. */
interface Choice {
  value: string;
  name?: string;
  description?: string;
}

/** A `select` of the session's `configOptions`, cleaned. */
interface Selector {
  id: string;
  category?: string;
  current?: string;
  choices: Choice[];
}

/** The session's `configOptions`, cleaned: undefined when the CLI gave none. */
function selectors(raw: unknown): Selector[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Selector[] = [];
  for (const option of raw.slice(0, 64)) {
    if (!isObject(option) || option.type !== 'select') continue;
    const selectorId = id(option.id);
    if (!selectorId) continue;
    const choices: Choice[] = [];
    const add = (list: unknown, depth: number) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (choices.length >= MODEL_LIMIT) return;
        if (!isObject(item)) continue;
        const value = id(item.value);
        if (value) choices.push({ value, name: text(item.name), description: text(item.description) });
        // Groups hold their choices one level down.
        else if (depth === 0) add(item.options, 1);
      }
    };
    add(option.options, 0);
    out.push({ id: selectorId, category: text(option.category, 64), current: id(option.currentValue), choices });
  }
  return out;
}

/** The legacy `modes` (`availableModes`) or `models` (`availableModels`) of a session, as choices. */
function legacy(raw: unknown, list: string, key: string, current: string): { current?: string; choices: Choice[] } | undefined {
  if (!isObject(raw) || !Array.isArray(raw[list])) return undefined;
  const choices = (raw[list] as unknown[]).slice(0, MODEL_LIMIT).flatMap((item): Choice[] => {
    const value = isObject(item) ? id(item[key]) : undefined;
    return value && isObject(item) ? [{ value, name: text(item.name), description: text(item.description) }] : [];
  });
  return { current: id(raw[current]), choices };
}

/** The list of models a selector gives, for the catalog. `isDefault`: its current value is the CLI's default. */
function modelsOf(choices: { current?: string; choices: Choice[] }, isDefault: boolean): AgentModel[] {
  return cleanModels(
    choices.choices.map((choice) => ({
      id: choice.value,
      name: choice.name,
      description: choice.description,
      default: isDefault && choice.value === choices.current,
    })),
  );
}

/** The commands an `available_commands_update` lists, cleaned. */
function commandsOf(raw: unknown): AgentCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= COMMAND_LIMIT) break;
    if (!isObject(item)) continue;
    const name = typeof item.name === 'string' && /^[^\s/]{1,64}$/.test(item.name) ? item.name : undefined;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const hint = isObject(item.input) ? text(item.input.hint) : undefined;
    const description = text(item.description);
    out.push({ name, ...(description ? { description } : {}), ...(hint ? { argumentHint: hint } : {}) });
  }
  return out;
}

/** A tool's input as it is stored: as given, unless too large. */
function bounded(value: unknown): unknown {
  if (value === undefined) return {};
  try {
    return JSON.stringify(value).length <= INPUT_LIMIT ? value : { omitted: 'input too large' };
  } catch {
    return { omitted: 'input not serializable' };
  }
}

/** Fields of a tool call as its updates said them, the latest of each. */
interface ToolFields {
  title?: unknown;
  kind?: unknown;
  status?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  /** Not in ACP v1: OpenCode names the tool here, besides its title. */
  name?: unknown;
}

const TOOL_FIELDS = ['title', 'kind', 'status', 'rawInput', 'rawOutput', 'content', 'locations', 'name'] as const;

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

function toolName(fields: ToolFields): string {
  return text(fields.name, ID_LIMIT) ?? text(fields.title, ID_LIMIT) ?? text(fields.kind, ID_LIMIT) ?? 'tool';
}

function paths(fields: ToolFields): string[] {
  if (!Array.isArray(fields.locations)) return [];
  return fields.locations.flatMap((location) => (isObject(location) && typeof location.path === 'string' ? [location.path] : [])).slice(0, 100);
}

/** What the call does in shared terms, only when its fields say it plainly. */
function toolDetail(fields: ToolFields): ToolDetail | undefined {
  const input = isObject(fields.rawInput) ? fields.rawInput : {};
  if (fields.kind === 'execute') {
    const command = Array.isArray(input.command)
      ? input.command.every((part) => typeof part === 'string')
        ? input.command.join(' ')
        : undefined
      : typeof input.command === 'string'
        ? input.command
        : undefined;
    if (command) return { kind: 'command', command, ...(typeof input.cwd === 'string' ? { cwd: input.cwd } : {}) };
    return undefined;
  }
  // A change of a file is said by a diff of it; without one, nothing tells whether it was added or updated.
  const changes: FileChange[] = Array.isArray(fields.content)
    ? fields.content.flatMap((part): FileChange[] =>
        isObject(part) && part.type === 'diff' && typeof part.path === 'string'
          ? [{ path: part.path, operation: part.oldText === null || part.oldText === undefined ? 'add' : 'update' }]
          : [],
      )
    : [];
  if (changes.length) return { kind: 'file_change', changes: changes.slice(0, 100) };
  if (fields.kind === 'delete') {
    const deleted = paths(fields).map((path): FileChange => ({ path, operation: 'delete' }));
    if (deleted.length) return { kind: 'file_change', changes: deleted };
  }
  return undefined;
}

/** The text of a call's output: its text contents, and the files its diffs change. */
function toolOutput(fields: ToolFields): string {
  let out = '';
  if (Array.isArray(fields.content)) {
    for (const part of fields.content) {
      if (!isObject(part)) continue;
      const line =
        part.type === 'content' && isObject(part.content) && part.content.type === 'text' && typeof part.content.text === 'string'
          ? part.content.text
          : part.type === 'diff' && typeof part.path === 'string'
            ? `changed ${part.path}`
            : undefined;
      if (line !== undefined) out = append(out, out ? `\n${line}` : line, TOOL_TEXT_LIMIT);
    }
  }
  if (!out && typeof fields.rawOutput === 'string') out = fields.rawOutput.slice(0, TOOL_TEXT_LIMIT);
  return out;
}

/** A plan's entries as markdown. */
function planText(entries: unknown[]): string {
  return entries
    .slice(0, 200)
    .flatMap((entry) => {
      if (!isObject(entry) || typeof entry.content !== 'string') return [];
      const step = entry.content.slice(0, 2_000);
      if (entry.status === 'completed') return [`- [x] ${step}`];
      return [`- [ ] ${step}${entry.status === 'in_progress' ? ' (in progress)' : ''}`];
    })
    .join('\n');
}

/** A message of the CLI that is valid JSON-RPC 2.0, by kind. */
type Envelope =
  | { kind: 'response'; id: number | string | null; result: Record<string, unknown>; error?: undefined }
  | { kind: 'response'; id: number | string | null; result?: undefined; error: { code: number; message: string } }
  | { kind: 'request'; id: number | string; method: string; params: unknown }
  | { kind: 'notification'; method: string; params: unknown };

/**
 * What a line of the CLI is, or undefined when it is not JSON-RPC 2.0: no
 * `"jsonrpc": "2.0"`, a response with neither or both of result and error, an
 * error without a numeric code and a text message, a method that is not a text,
 * an id that is neither a number nor a text. Such a line never counts as an answer.
 */
function envelope(value: unknown): Envelope | undefined {
  if (!isObject(value) || value.jsonrpc !== '2.0') return undefined;
  const { id: messageId, method } = value;
  if (method === undefined) {
    if (typeof messageId !== 'number' && typeof messageId !== 'string' && messageId !== null) return undefined;
    if ('result' in value === 'error' in value) return undefined;
    if ('error' in value) {
      const error = value.error;
      if (!isObject(error) || typeof error.code !== 'number' || !Number.isFinite(error.code) || typeof error.message !== 'string') return undefined;
      return { kind: 'response', id: messageId, error: { code: error.code, message: error.message } };
    }
    return { kind: 'response', id: messageId, result: isObject(value.result) ? value.result : {} };
  }
  if (typeof method !== 'string') return undefined;
  if (messageId === undefined) return { kind: 'notification', method, params: value.params };
  if (typeof messageId !== 'number' && typeof messageId !== 'string') return undefined;
  return { kind: 'request', id: messageId, method, params: value.params };
}

type Outcome = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };
const CANCELLED: Outcome = { outcome: 'cancelled' };

/** The one option of `kind` the CLI offered; none when there is none or more than one. */
function option(options: unknown, kind: string): Outcome | undefined {
  if (!Array.isArray(options)) return undefined;
  const matches = options.filter((offered) => isObject(offered) && offered.kind === kind && typeof offered.optionId === 'string');
  return matches.length === 1 ? { outcome: 'selected', optionId: (matches[0] as { optionId: string }).optionId } : undefined;
}

interface ToolCall {
  id: string;
  fields: ToolFields;
  started: boolean;
  ended: boolean;
}

interface Block {
  kind: 'text' | 'reasoning' | 'plan';
  /** The `messageId` its chunks came with. */
  source?: string;
  id: string;
  text: string;
}

interface Turn {
  onEvent: (event: AdapterEvent) => void;
  finish: (result: TurnResult) => void;
  /** `session/prompt` went out and is not answered: meanwhile the session's updates are this turn's. */
  prompting: boolean;
  /** The JSON-RPC id of its `session/prompt`. */
  promptId?: number;
  cancelling: boolean;
  /** Withdraws the host's requests of this turn once it is cancelled or over. */
  withdraw: AbortController;
  /** The agent's text, joined: the answer. */
  answer: string;
  block?: Block;
  /** Ids given to blocks so far: a `messageId` that comes back after a tool opens a block of its own. */
  ids: Set<string>;
  /** The `messageId`s its chunks came with. */
  sources: Set<string>;
  blocks: number;
  tools: Map<string, ToolCall>;
  lastPlan?: string;
  plans: number;
  /** The CLI left the mode it was set to: why the turn ends as a failure. */
  violation?: string;
  /** Ends the process if the CLI does not end the turn soon after leaving its mode. */
  violationTimer?: NodeJS.Timeout;
  /** It was told that the CLI sent what is not JSON-RPC. */
  warned?: boolean;
  /** Its prompt could not be written: the CLI's input was closed. */
  unwritten?: boolean;
}

/**
 * Drives a CLI that speaks the Agent Client Protocol v1 (JSON-RPC over stdio):
 * one process per session, holding one session of the CLI. The profile, the
 * host's configuration, names the command and what was checked of the CLI; its
 * name is the adapter's `kind`.
 */
export class AcpAdapter implements AgentAdapter {
  readonly kind: string;
  readonly capabilities: AdapterCapabilities;
  /** Present only for a profile whose CLI answers `session/options` (`verified.sessionOptions`). */
  readonly listModels?: (options: ListModelsOptions) => Promise<AgentModel[]>;
  private readonly profile: AcpProfile;
  private readonly verified: AcpVerified;
  private readonly command: string;
  private readonly args: string[];

  constructor(kind: string, profile: AcpProfile) {
    checkProfile(kind, profile);
    this.kind = kind;
    this.profile = profile;
    this.verified = profile.verified ?? {};
    const shim = resolveWindowsShim(profile.command);
    // A path relative to the host's directory: each session starts in its agent's own, so it is made absolute now.
    const command = !isAbsolute(profile.command) && /[\\/]/.test(profile.command) ? resolve(profile.command) : profile.command;
    this.command = shim?.command ?? command;
    this.args = [...(shim?.args ?? []), ...(profile.args ?? [])];
    const verified = this.verified;
    const modes = verified.modes;
    this.capabilities = {
      interrupt: true, // session/cancel
      approvals: true, // session/request_permission, when the agent asks
      reasoning: true, // agent_thought_chunk
      streaming: true, // the chunks themselves
      ...(verified.resume ? { resume: true } : {}),
      ...(verified.commands ? { commands: true } : {}),
      ...(verified.models ? { models: true } : {}),
      ...(verified.images ? { attachments: { images: true, files: [], steer: false } } : {}),
      ...(modes ? { modes: RUN_MODES.filter((mode) => modes[mode] !== undefined) } : {}),
      ...(verified.planModeId ? { planMode: true, planApproval: false } : {}),
    };
    if (verified.sessionOptions) this.listModels = (options) => this.probeModels(options);
  }

  checkSpec(spec: { mode?: RunMode; interaction?: InteractionMode; options: Record<string, unknown> }): void {
    for (const key of Object.keys(spec.options)) {
      if (key !== 'acpMode') {
        throw new Error(`the "${this.kind}" adapter takes no option "${key}": only acpMode; its command and environment are the host's`);
      }
    }
    const { acpMode } = spec.options as AcpAgentOptions;
    if (acpMode !== undefined && (typeof acpMode !== 'string' || !acpMode || acpMode.length > ID_LIMIT)) {
      throw new Error('acpMode must be a mode id of the CLI');
    }
    if (acpMode !== undefined && (spec.mode !== undefined || spec.interaction !== undefined)) {
      throw new Error('acpMode goes without mode and interaction: with them the engine sets the mode');
    }
    if (spec.mode !== undefined && !this.verified.modes) {
      throw new Error(
        `the "${this.kind}" profile has no verified modes, so mode "${spec.mode}" cannot be guaranteed; use options.acpMode for a mode of the CLI`,
      );
    }
  }

  /** `initialize` and `session/options`, no session: nothing of an agent's, no MCP, no login. */
  private probeModels(options: ListModelsOptions): Promise<AgentModel[]> {
    let step: 'initialize' | 'session/options' = 'initialize';
    return probeJsonl({
      command: this.command,
      args: this.args,
      cwd: options.cwd,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.profile.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      name: this.kind,
      // The same limits as a session: a line no longer than a session reads, and only valid JSON-RPC.
      maxLineBytes: ACP_MAX_LINE_BYTES,
      begin: (child) => child.write(rpc(1, 'initialize', initializeParams())),
      onJson: (value, child) => {
        const message = envelope(value);
        if (message?.kind !== 'response' || message.id !== (step === 'initialize' ? 1 : 2)) return undefined;
        if (message.error) {
          if (step === 'session/options' && message.error.code === METHOD_NOT_FOUND) throw new Error(`${this.kind} does not answer session/options`);
          throw new Error(`${this.kind} refused ${step}: ${diagnostic(message.error.message, [], 'start')}`);
        }
        const result = message.result;
        if (step === 'initialize') {
          if (result.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error(versionText(this.kind, result.protocolVersion));
          const caps = isObject(result.agentCapabilities) ? result.agentCapabilities : {};
          // Asked only of a CLI that says it answers it: anything else may open what a probe must not.
          if (!(isObject(caps.sessionCapabilities) && isObject(caps.sessionCapabilities.options))) {
            throw new Error(`${this.kind} does not offer session/options`);
          }
          step = 'session/options';
          child.write(rpc(2, 'session/options', { cwd: options.cwd }));
          return undefined;
        }
        const model = selectors(result.configOptions)?.find((selector) => selector.category === 'model');
        if (!model) throw new Error(`${this.kind} answered session/options without a model selector`);
        return modelsOf(model, true);
      },
    });
  }

  open(input: SessionInput): AgentSession {
    const kind = this.kind;
    const verified = this.verified;
    const timeoutMs = this.profile.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const options = input.options as AcpAgentOptions;
    const secrets = secretsOf(input.mcp.url);
    /** A text of the CLI's for an error: no secret, no control characters, short. */
    const clean = (text: string) => diagnostic(text, secrets, 'start');

    let alive = true;
    let sessionId = input.sessionId;
    let turn: Turn | undefined;
    let prepared: Promise<void> | undefined;
    /** The instructions go before the first prompt of each process. */
    let instructed = false;
    let nextId = 1;
    const pending = new Map<
      number,
      {
        method: string;
        /** Runs as the answer is read, before any line that came after it. */
        onAnswer?: (value: Record<string, unknown>) => void;
        resolve: (value: Record<string, unknown>) => void;
        reject: (error: Error) => void;
      }
    >();
    /** Requests of the CLI not answered yet, by their JSON-RPC id, and the latest ones answered. */
    const inbound = new Set<string>();
    const answered = new Set<string>();
    /** What `initialize` said. */
    let agent = { load: false, resume: false, http: false, image: false };
    let config: Selector[] = [];
    let legacyModes: { current?: string; choices: Choice[] } | undefined;
    let legacyModels: { current?: string; choices: Choice[] } | undefined;
    /**
     * Message and tool call ids of the turns that ended in this process, the latest kept: output
     * that names one is late, whatever turn is running when it comes.
     */
    const past = new Set<string>();
    /** Commands the CLI listed last. */
    let commands = new Set<string>();
    /** The mode id the session was set to and must keep: with a unified mode or plan. */
    let held: string | undefined;
    /** The run mode in effect, which may be less than the one asked for. */
    let mode = input.mode;
    const planning = input.interaction === 'plan';
    const guarded = input.mode !== undefined || input.interaction !== undefined;

    const modeSelector = () => config.find((selector) => selector.category === 'mode');
    const modelSelector = () => config.find((selector) => selector.category === 'model');
    const currentMode = () => modeSelector()?.current ?? legacyModes?.current;
    /** By which API the mode held was confirmed: only that one says what it is now. */
    let modeApi: 'config' | 'legacy' | undefined;
    /** Why the mode held is in doubt: a signal since it was confirmed, by either API, said otherwise. */
    let contradicted: string | undefined;
    const modeNow = () => (modeApi === 'legacy' ? legacyModes?.current : modeApi === 'config' ? modeSelector()?.current : currentMode());

    let child!: JsonlProcess;
    /**
     * Hands an event of the running turn to the host, without the relay's secrets (but for an id
     * that goes back to the CLI, which is given as it is). A handler that throws fails the turn,
     * and the process goes: nothing of the turn is left waiting.
     */
    const emit = (current: Turn, event: AdapterEvent, clean = true) => {
      if (turn !== current) return;
      try {
        current.onEvent(clean ? scrub(event, secrets) : event);
      } catch (error) {
        shut(`the handler of the turn's events failed: ${error instanceof Error ? error.message : String(error)}`, { kind: 'unknown' });
      }
    };
    const report = (status: Parameters<NonNullable<SessionInput['onStatus']>>[0]) => input.onStatus?.(scrub(status, secrets));
    /** False when it surely went nowhere; `failed` is told if the pipe breaks before it is out (the CLI closed its stdin). */
    const write = (message: Record<string, unknown>, failed?: () => void) =>
      alive && child.write({ jsonrpc: '2.0', ...message }, failed);

    const reportStatus = () => {
      const model = modelSelector()?.current ?? legacyModels?.current;
      const effort = config.find((selector) => selector.category === 'thought_level')?.current;
      const permissionMode = currentMode();
      report({
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        // What is known only: the ids of a profile's checked modes say it.
        ...(guarded ? { mode, interaction: planning && held === verified.planModeId ? 'plan' : 'default' } : {}),
      });
    };

    /** The process is of no more use: everything waiting on it ends, and so does it. */
    const shut = (reason: string, failure: TurnFailure = { kind: 'transport' }) => {
      if (!alive) return;
      alive = false;
      const error = new Failure(reason, failure);
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      // A turn stopped for leaving its mode fails for that, however its process ends.
      if (turn?.violation) settle(turn, { text: turn.violation, isError: true, failure: { kind: 'permission', sessionReusable: true } });
      else if (turn) settle(turn, { text: reason, isError: true, failure });
      child.kill();
    };

    /**
     * Sends a request. `limit` null waits as long as the process lives; `onAnswer` runs as the
     * answer is read, so that what the CLI says after it, in the same burst of output, comes after it.
     */
    const send = (
      method: string,
      params: unknown,
      options: {
        limit?: number | null;
        /** Told the request's id before it goes. */
        sending?: (requestId: number) => void;
        onAnswer?: (value: Record<string, unknown>) => void;
      } = {},
    ): Promise<Record<string, unknown>> => {
      if (!alive) return Promise.reject(new Failure(`${kind} is not running`, { kind: 'transport' }));
      const limit = options.limit === undefined ? timeoutMs : options.limit;
      const requestId = nextId++;
      options.sending?.(requestId);
      return new Promise((resolve, reject) => {
        const timer =
          limit === null
            ? undefined
            : setTimeout(() => shut(`${kind} did not answer ${method} within ${limit < 1000 ? `${limit} ms` : `${Math.round(limit / 1000)} s`}`), limit);
        pending.set(requestId, {
          method,
          onAnswer: options.onAnswer,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        const notWritten = () => {
          if (!pending.has(requestId)) return;
          // A prompt that could not be written surely never reached the CLI.
          if (turn?.promptId === requestId) turn.unwritten = true;
          shut(`could not write ${method} to ${kind} (its input is closed)`);
        };
        if (!write({ id: requestId, method, params }, notWritten)) notWritten();
      });
    };

    const settle = (current: Turn, result: Omit<TurnResult, 'sessionId'>) => {
      if (turn !== current) return;
      turn = undefined;
      for (const source of current.sources) remember(`message ${source}`);
      for (const callId of current.tools.keys()) remember(`tool ${callId}`);
      clearTimeout(current.violationTimer);
      current.withdraw.abort();
      // Ended before its prompt was written: surely never reached the CLI.
      const undelivered = (current.promptId === undefined && !result.interrupted) || current.unwritten ? { undelivered: true } : {};
      // The id is the CLI's own and goes back to it: never cleaned (one with a secret was refused).
      current.finish({ ...scrub(result, secrets), sessionId, ...undelivered });
      // A CLI that left the mode it was held to does not get another prompt.
      if (current.violation) shut(current.violation, { kind: 'permission', sessionReusable: true });
    };

    const remember = (key: string) => {
      past.delete(key);
      past.add(key);
      if (past.size > PAST_LIMIT) past.delete(past.values().next().value!);
    };

    const closeBlock = (current: Turn) => {
      const block = current.block;
      if (!block) return;
      current.block = undefined;
      emit(current, { type: block.kind, text: block.text, id: block.id });
    };

    const startTool = (current: Turn, call: ToolCall) => {
      if (call.started) return;
      call.started = true;
      closeBlock(current);
      const detail = toolDetail(call.fields);
      emit(current, {
        type: 'tool_use',
        id: call.id,
        name: toolName(call.fields),
        input: bounded(call.fields.rawInput),
        ...(detail ? { detail } : {}),
      });
    };

    const endTool = (current: Turn, call: ToolCall) => {
      if (call.ended) return;
      startTool(current, call);
      call.ended = true;
      const status = call.fields.status;
      const output = toolOutput(call.fields);
      emit(current, {
        type: 'tool_result',
        id: call.id,
        isError: status !== 'completed',
        text: output || (status === 'completed' ? '' : String(status)),
      });
    };

    /** The call of `toolCallId`, with the fields of `update` over what was known. */
    const toolCall = (current: Turn, update: Record<string, unknown>): ToolCall | undefined => {
      const callId = id(update.toolCallId);
      if (!callId || past.has(`tool ${callId}`)) return undefined;
      let call = current.tools.get(callId);
      if (!call) {
        if (current.tools.size >= MAX_TOOLS) return undefined;
        call = { id: callId, fields: {}, started: false, ended: false };
        current.tools.set(callId, call);
      }
      for (const key of TOOL_FIELDS) {
        if (update[key] !== undefined && update[key] !== null) call.fields[key] = update[key];
      }
      return call;
    };

    const chunk = (current: Turn, kind: Block['kind'], update: Record<string, unknown>) => {
      const content = update.content;
      // Text only: images and other blocks of the answer have no item of their own.
      if (!isObject(content) || content.type !== 'text' || typeof content.text !== 'string' || !content.text) return;
      const source = id(update.messageId);
      if (source !== undefined && past.has(`message ${source}`)) return;
      if (current.block && (current.block.kind !== kind || current.block.source !== source)) closeBlock(current);
      if (!current.block) {
        let blockId = source ?? `block-${++current.blocks}`;
        for (let n = 2; current.ids.has(blockId); n++) blockId = `${source ?? 'block'}#${n}`;
        current.ids.add(blockId);
        if (source !== undefined) current.sources.add(source);
        current.block = { kind, source, id: blockId, text: '' };
      }
      const block = current.block;
      if (kind !== 'reasoning') current.answer = append(current.answer, content.text);
      // The pieces of a block carry no more than its item will.
      const piece = content.text.slice(0, Math.max(0, TEXT_LIMIT - block.text.length));
      if (!piece) return;
      block.text += piece;
      emit(current, { type: 'delta', kind, id: block.id, text: piece });
    };

    /**
     * The CLI says, by one of its two APIs, that it is in mode `modeId` now (undefined: a selector
     * without a mode, or an announcement without a usable id). Against a mode held, anything that
     * is not it or narrower counts, whichever API says it; so does the loss of the selector of the
     * API the mode was confirmed by. In a turn, that stops the turn.
     */
    const observeMode = (source: 'config' | 'legacy', modeId: string | undefined) => {
      if (held !== undefined) {
        const off = modeId === undefined ? source === modeApi || source === 'legacy' : modeId !== held && !narrowerOrEqual(modeId);
        if (off) {
          const reason =
            modeId === undefined
              ? `${kind} stopped saying its mode (it was "${held}")`
              : `${kind} changed its mode from "${held}" to "${modeId}"`;
          contradicted ??= reason;
          const current = turn;
          if (current?.prompting && !current.violation) violate(current, `${reason} during the turn; the turn was stopped`);
        }
      }
      reportStatus();
    };

    /** The CLI may now do what it was not to: the turn stops, and the process goes with it, soon. */
    const violate = (current: Turn, reason: string) => {
      current.violation = reason;
      cancel(current);
      current.violationTimer = setTimeout(() => shut(reason, { kind: 'permission', sessionReusable: true }), VIOLATION_GRACE_MS);
    };

    /** A mode id that allows no more than the one held: one of the checked ids at or under the run mode. */
    const narrowerOrEqual = (modeId: string): boolean => {
      if (planning) return modeId === verified.planModeId;
      const modes = verified.modes;
      if (!modes) return false;
      // Held without a run mode only on the way out of plan, at the floor.
      const limit = RUN_MODES.indexOf(mode ?? 'approval-required');
      return RUN_MODES.some((candidate, index) => index <= limit && modes[candidate] === modeId);
    };

    const onUpdate = (params: unknown) => {
      if (!isObject(params) || sessionId === undefined || params.sessionId !== sessionId || !isObject(params.update)) return;
      const update = params.update;
      switch (update.sessionUpdate) {
        case 'available_commands_update':
          if (!verified.commands) return;
          {
            const listed = commandsOf(update.availableCommands);
            commands = new Set(listed.map((command) => command.name));
            input.onCommands?.(scrub(listed, secrets));
          }
          return;
        case 'current_mode_update':
          if (legacyModes) legacyModes = { ...legacyModes, current: id(update.currentModeId) };
          observeMode('legacy', id(update.currentModeId));
          return;
        case 'config_option_update': {
          const updated = selectors(update.configOptions);
          if (!updated) return;
          config = updated;
          observeMode('config', modeSelector()?.current);
          return;
        }
        case 'usage_update': {
          const used = update.used;
          const size = update.size;
          if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return;
          report({
            context: { usedTokens: Math.round(used), ...(typeof size === 'number' && Number.isFinite(size) && size > 0 ? { maxTokens: Math.round(size) } : {}) },
          });
          return;
        }
      }
      // What follows is the turn's: before the prompt (a replay, an echo) or after its answer, it is no one's.
      const current = turn;
      if (!current?.prompting) return;
      switch (update.sessionUpdate) {
        case 'agent_message_chunk':
          chunk(current, planning && held === verified.planModeId ? 'plan' : 'text', update);
          return;
        case 'agent_thought_chunk':
          chunk(current, 'reasoning', update);
          return;
        case 'tool_call':
        case 'tool_call_update': {
          const call = toolCall(current, update);
          if (!call) return;
          closeBlock(current);
          const status = call.fields.status;
          if (status === 'in_progress') startTool(current, call);
          else if (typeof status === 'string' && TERMINAL.has(status)) endTool(current, call);
          return;
        }
        case 'plan': {
          if (!Array.isArray(update.entries)) return;
          const plan = planText(update.entries);
          if (!plan || plan === current.lastPlan) return;
          current.lastPlan = plan;
          closeBlock(current);
          emit(current, { type: 'plan', text: plan, id: `plan-${++current.plans}` });
          return;
        }
      }
      // An echo of the prompt, and anything else, has no item.
    };

    /** Answers a permission request of the CLI: an option it offered, or `cancelled`. */
    const permission = async (params: unknown): Promise<Outcome> => {
      const current = turn;
      const offered = isObject(params) ? params.options : undefined;
      const refusal = option(offered, 'reject_once') ?? CANCELLED;
      if (!isObject(params) || params.sessionId !== sessionId || !current?.prompting) return refusal;
      if (current.cancelling) return CANCELLED;
      const toolCallParams = isObject(params.toolCall) ? params.toolCall : {};
      const callId = id(toolCallParams.toolCallId);
      // A call of a turn that ended is not this turn's: nothing it asks is granted now.
      if (callId !== undefined && past.has(`tool ${callId}`)) return refusal;
      const call = toolCall(current, toolCallParams);
      // A call the adapter does not follow (no id, or past the limit of calls) is not asked about.
      if (!call) return refusal;
      startTool(current, call);
      if (!input.requestApproval) return refusal;
      const fields = call.fields;
      const locations = paths(fields);
      const asked = {
        ...(text(fields.title, 2_000) ? { title: text(fields.title, 2_000) } : {}),
        ...(typeof fields.kind === 'string' ? { kind: fields.kind } : {}),
        input: bounded(fields.rawInput),
        ...(locations.length ? { locations } : {}),
      };
      let decision;
      try {
        // Once: an option of ACP grants one call; what the host accepts for the session is not an ACP rule.
        decision = await input.requestApproval(scrub(toolName(fields), secrets), scrub(asked, secrets), {
          once: true,
          signal: current.withdraw.signal,
        });
      } catch {
        return CANCELLED;
      }
      // Withdrawn meanwhile (cancelled, ended, closed): no late authorization.
      if (turn !== current || current.withdraw.signal.aborted || !alive) return CANCELLED;
      switch (decision.type) {
        case 'accept':
        case 'acceptForSession':
          return option(offered, 'allow_once') ?? CANCELLED;
        case 'decline':
          return option(offered, 'reject_once') ?? CANCELLED;
        default:
          return CANCELLED;
      }
    };

    const onRequest = (requestId: number | string, method: string, params: unknown) => {
      if (method !== 'session/request_permission') {
        // Nothing of the client's side is offered: no files, no terminals, no questions.
        write({ id: requestId, error: { code: METHOD_NOT_FOUND, message: `${method} is not offered by this client` } });
        return;
      }
      const key = JSON.stringify(requestId);
      // The same call again, waiting or answered: one answer per call.
      if (inbound.has(key) || answered.has(key)) return;
      const answer = (outcome: Outcome) => {
        inbound.delete(key);
        answered.add(key);
        if (answered.size > PAST_LIMIT) answered.delete(answered.values().next().value!);
        write({ id: requestId, result: { outcome } });
      };
      if (inbound.size >= MAX_INBOUND) return answer(CANCELLED);
      inbound.add(key);
      void permission(params).then(answer);
    };

    /** Says once per turn that the CLI sent what is not JSON-RPC; outside a turn there is no one to tell. */
    const malformed = () => {
      const current = turn;
      if (!current || current.warned) return;
      current.warned = true;
      emit(current, { type: 'notice', level: 'warning', text: `Ignored a message from ${kind} that is not valid JSON-RPC 2.0.` });
    };

    const onMessage = (value: unknown) => {
      if (!alive) return;
      const message = envelope(value);
      if (!message) return malformed();
      try {
        if (message.kind === 'response') {
          // Only to a request of this process that is still waiting.
          const waiter = typeof message.id === 'number' ? pending.get(message.id) : undefined;
          if (!waiter) return;
          pending.delete(message.id as number);
          // What comes after the answer to a prompt, in the same burst of output too, is no longer its turn's.
          const current = turn;
          if (current && current.promptId === message.id) current.prompting = false;
          if (message.error) {
            waiter.reject(new RpcError(waiter.method, message.error, clean));
            return;
          }
          try {
            waiter.onAnswer?.(message.result);
          } catch (error) {
            // The request is settled whatever its answer's handling does.
            waiter.reject(error instanceof Error ? error : new Error(String(error)));
            throw error;
          }
          waiter.resolve(message.result);
        } else if (message.kind === 'request') onRequest(message.id, message.method, message.params);
        else if (message.method === 'session/update') onUpdate(message.params);
      } catch (error) {
        // What a callback of the host threw ends this process, never the reading of its output.
        shut(`handling a message of ${kind} failed: ${error instanceof Error ? error.message : String(error)}`, { kind: 'unknown' });
      }
    };

    child = openJsonl({
      command: this.command,
      args: this.args,
      cwd: input.cwd,
      onJson: onMessage,
      maxLineBytes: ACP_MAX_LINE_BYTES,
      onLineTooLong: () => shut(`${kind} wrote a line longer than ${ACP_MAX_LINE_BYTES / (1024 * 1024)} MiB; its process was ended`),
    });
    child.closed.then(
      ({ code, stderr }) => shut(`${kind} exited with code ${code}. ${diagnostic(stderr, secrets)}`.trim()),
      (error: Error) => shut(`${kind} could not run: ${diagnostic(error.message, secrets)}`),
    );

    const mcpServers = () =>
      agent.http
        ? [{ type: 'http', name: input.mcp.name, url: input.mcp.url, headers: [] }]
        : [
            {
              name: input.mcp.name,
              command: process.execPath,
              args: ['--disable-warning=ExperimentalWarning', MCP_STDIO_SHIM],
              // The private URL goes in the environment, never in the arguments.
              env: [{ name: MCP_URL_ENV, value: input.mcp.url }],
            },
          ];

    /** Takes what an answer that opens or changes the session says of its modes and models. */
    const takeSession = (result: Record<string, unknown>) => {
      const found = selectors(result.configOptions);
      if (found) config = found;
      legacyModes = legacy(result.modes, 'availableModes', 'id', 'currentModeId') ?? legacyModes;
      legacyModels = legacy(result.models, 'availableModels', 'modelId', 'currentModelId') ?? legacyModels;
    };

    /** The mode `modeId` is confirmed by `api`: from now on, what says otherwise counts. */
    const confirm = (api: 'config' | 'legacy', modeId: string) => {
      if (!guarded) return;
      held = modeId;
      modeApi = api;
      contradicted = undefined;
    };

    /** A refusal of the CLI to change its mode: nothing runs, as when the mode is not offered. */
    const refusedMode = (modeId: string, request: Promise<unknown>) =>
      request.catch((error: unknown) => {
        if (error instanceof RpcError) throw new Failure(`${kind} refused mode "${modeId}": ${error.message}`, { kind: 'permission', sessionReusable: true });
        throw error;
      });

    /** Sets the session's mode to `modeId`, and makes sure it took and stayed. */
    const setMode = async (modeId: string) => {
      const selector = modeSelector();
      if (selector) {
        if (selector.current === modeId) confirm('config', modeId);
        else {
          await refusedMode(
            modeId,
            send('session/set_config_option', { sessionId, configId: selector.id, value: modeId }, {
              onAnswer: (result) => {
                takeSession(result);
                confirm('config', modeId);
              },
            }),
          );
        }
        // What it said since, in the same burst of output as the answer too, counts: not the answer alone.
        if (contradicted || modeSelector()?.current !== modeId) {
          throw new Failure(`${kind} did not confirm mode "${modeId}"${contradicted ? ` (${contradicted})` : ''}`, { kind: 'permission', sessionReusable: true });
        }
        return;
      }
      if (legacyModes) {
        if (legacyModes.current === modeId) confirm('legacy', modeId);
        else {
          // ACP's answer to session/set_mode is empty: its success is the CLI's word that the mode is set.
          await refusedMode(
            modeId,
            send('session/set_mode', { sessionId, modeId }, {
              onAnswer: () => {
                legacyModes = legacyModes && { ...legacyModes, current: modeId };
                confirm('legacy', modeId);
              },
            }),
          );
        }
        if (contradicted || legacyModes?.current !== modeId) {
          throw new Failure(`${kind} did not keep mode "${modeId}"${contradicted ? ` (${contradicted})` : ''}`, { kind: 'permission', sessionReusable: true });
        }
        return;
      }
      throw new Failure(`${kind} offers no modes, so mode "${modeId}" cannot be set`, { kind: 'permission', sessionReusable: true });
    };

    const offersMode = (modeId: string) =>
      (modeSelector()?.choices ?? legacyModes?.choices ?? []).some((choice) => choice.value === modeId);

    /** The mode id this session is to be in, or undefined to leave the CLI's. */
    const wantedMode = (): string | undefined => {
      const modes = verified.modes;
      if (planning) {
        const planId = verified.planModeId!;
        if (!offersMode(planId)) {
          input.onCapabilities?.({ planMode: false });
          throw new Failure(`${kind} does not offer its plan mode "${planId}" in this session`, { kind: 'permission', sessionReusable: true });
        }
        return planId;
      }
      if (mode !== undefined && modes) {
        const asked = modes[mode];
        if (asked !== undefined && offersMode(asked)) return asked;
        const floor = modes['approval-required'];
        if (!offersMode(floor)) {
          throw new Failure(`${kind} does not offer "${floor}", the mode that asks before acting`, { kind: 'permission', sessionReusable: true });
        }
        // What this session offers bounds what the agent asks for from now on.
        input.onCapabilities?.({ modes: RUN_MODES.filter((candidate) => modes[candidate] !== undefined && offersMode(modes[candidate]!)) });
        mode = 'approval-required';
        return floor;
      }
      if (input.interaction === 'default' && modes) {
        // Out of plan with no run mode asked for: the floor, whatever mode the conversation was left in.
        mode = 'approval-required';
        return modes['approval-required'];
      }
      if (options.acpMode !== undefined) {
        if (!offersMode(options.acpMode)) {
          throw new Failure(`${kind} does not offer mode "${options.acpMode}"`, { kind: 'permission', sessionReusable: true });
        }
        return options.acpMode;
      }
      return undefined;
    };

    /** A model the CLI listed and then refused is the provider's failure, as one it does not list. */
    const refusedModel = (request: Promise<unknown>) =>
      request.catch((error: unknown) => {
        if (error instanceof RpcError) throw new Failure(`${kind} refused model "${input.model}": ${error.message}`, { kind: 'provider', sessionReusable: true });
        throw error;
      });

    const applyModel = async () => {
      const model = input.model;
      if (model === undefined) return;
      const selector = modelSelector();
      if (selector) {
        if (!selector.choices.some((choice) => choice.value === model)) {
          throw new Failure(`${kind} does not offer model "${model}"`, { kind: 'provider', sessionReusable: true });
        }
        if (selector.current === model) return;
        await refusedModel(send('session/set_config_option', { sessionId, configId: selector.id, value: model }, { onAnswer: takeSession }));
        if (modelSelector()?.current !== model) throw new Failure(`${kind} did not confirm model "${model}"`, { kind: 'provider', sessionReusable: true });
        return;
      }
      if (legacyModels) {
        if (!legacyModels.choices.some((choice) => choice.value === model)) {
          throw new Failure(`${kind} does not offer model "${model}"`, { kind: 'provider', sessionReusable: true });
        }
        if (legacyModels.current === model) return;
        await refusedModel(
          send('session/set_model', { sessionId, modelId: model }, { onAnswer: () => (legacyModels = legacyModels && { ...legacyModels, current: model }) }),
        );
        return;
      }
      throw new Failure(`${kind} does not let a model be chosen`, { kind: 'provider', sessionReusable: true });
    };

    /** The session's mode is what it must be, before a prompt goes. */
    const holdMode = async () => {
      const wanted = wantedMode();
      if (wanted === undefined) return;
      await setMode(wanted);
      if (guarded) held = wanted;
    };

    /** The id `session/new` gave holds a secret. */
    let badId = false;

    const prepare = async () => {
      const init = await send('initialize', initializeParams());
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Failure(versionText(kind, init.protocolVersion), { kind: 'transport' });
      }
      const caps = isObject(init.agentCapabilities) ? init.agentCapabilities : {};
      const sessionCaps = isObject(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
      agent = {
        load: caps.loadSession === true,
        resume: isObject(sessionCaps.resume),
        http: isObject(caps.mcpCapabilities) && caps.mcpCapabilities.http === true,
        image: isObject(caps.promptCapabilities) && caps.promptCapabilities.image === true,
      };
      if (verified.resume && !agent.load && !agent.resume) input.onCapabilities?.({ resume: false });
      if (verified.images && !agent.image) input.onCapabilities?.({ attachments: { images: false, files: [], steer: false } });

      const params = { cwd: input.cwd, mcpServers: mcpServers() };
      if (sessionId !== undefined) {
        // `load` replays the conversation before it answers; the replay has no turn and is dropped.
        const method = agent.resume ? 'session/resume' : agent.load ? 'session/load' : undefined;
        if (!method) {
          throw new Failure(`${kind} cannot continue a conversation (it has neither session/resume nor session/load); start a new one with session.reset`, {
            kind: 'transport',
            sessionReusable: false,
          });
        }
        try {
          await send(method, { sessionId, ...params }, { onAnswer: takeSession });
        } catch (error) {
          if (error instanceof RpcError && lost(error)) {
            throw new Failure(`${kind} no longer has conversation ${sessionId}: ${error.message}`, { kind: 'transport', sessionReusable: false });
          }
          throw error;
        }
      } else {
        await send('session/new', params, {
          // Taken as the answer is read: what the CLI says of the new session right after it is about it.
          onAnswer: (opened) => {
            const newId = id(opened.sessionId);
            // An id goes back to the CLI as it is, so it is never cleaned: one that holds the relay's secret is refused.
            if (!newId || secrets.some((secret) => newId.includes(secret))) {
              badId = newId !== undefined;
              return;
            }
            sessionId = newId;
            // Said at once: the engine keeps it, also if what follows fails.
            if (turn) emit(turn, { type: 'session', sessionId: newId }, false);
            takeSession(opened);
          },
        });
        if (badId) {
          throw new Failure(`${kind} answered session/new with a session id that holds the relay's private address; the session was not used`, {
            kind: 'transport',
            sessionReusable: false,
          });
        }
        if (sessionId === undefined) throw new Failure(`${kind} answered session/new without a session id`, { kind: 'transport' });
        const catalog = modelSelector() ?? legacyModels;
        if (verified.models && catalog) input.onModels?.(scrub(modelsOf(catalog, true), secrets));
      }
      // What the CLI says it is in, before anything is changed: known also if a change fails.
      reportStatus();
      await applyModel();
      await holdMode();
      reportStatus();
    };

    /** Whether a refusal says the conversation itself is gone. */
    const lost = (error: RpcError) =>
      error.code === RESOURCE_NOT_FOUND || (error.code === INVALID_PARAMS && /not found|unknown session|no such session/i.test(error.raw));

    const blocksFor = async (prompt: string, attachments: TurnAttachment[] | undefined, command: boolean) => {
      const blocks: Array<Record<string, unknown>> = [];
      // ACP has no field for a system prompt: the relay's instructions are the first text the process gets.
      if (!command && !instructed && input.instructions) {
        blocks.push({ type: 'text', text: `<relay-instructions>\n${input.instructions}\n</relay-instructions>` });
      }
      blocks.push({ type: 'text', text: prompt });
      const images = (attachments ?? []).filter((attachment) => attachment.kind === 'image');
      if (images.length && !(verified.images && agent.image)) {
        input.onCapabilities?.({ attachments: { images: false, files: [], steer: false } });
        throw new Failure(`${kind} does not take images in a message; send the message again: its images will go as paths`, {
          kind: 'unknown',
          sessionReusable: true,
        });
      }
      for (const image of images) {
        let data: string;
        try {
          data = (await readFile(image.path)).toString('base64');
        } catch (error) {
          throw new Failure(`could not read attachment ${image.name}: ${error instanceof Error ? error.message : String(error)}`, {
            kind: 'unknown',
            sessionReusable: true,
          });
        }
        blocks.push({ type: 'image', mimeType: image.mimeType, data });
      }
      return blocks;
    };

    /** What the answer to `session/prompt` makes of the turn. */
    const ended = (current: Turn, result: Record<string, unknown>): Omit<TurnResult, 'sessionId'> => {
      closeBlock(current);
      // Calls that never said they ended: started, with no result made up.
      for (const call of current.tools.values()) startTool(current, call);
      if (current.violation) return { text: current.violation, isError: true, failure: { kind: 'permission', sessionReusable: true } };
      const answer = current.answer || (planning ? (current.lastPlan ?? '') : '');
      const reason = result.stopReason;
      switch (reason) {
        case 'end_turn':
          return { text: answer, isError: false };
        case 'max_tokens':
        case 'max_turn_requests': {
          const why = reason === 'max_tokens' ? 'the model reached its token limit' : 'the turn reached its limit of model requests';
          emit(current, { type: 'notice', level: 'warning', text: `The agent stopped: ${why}.` });
          return answer ? { text: answer, isError: false } : { text: `The agent stopped: ${why}.`, isError: true, failure: { kind: 'provider' } };
        }
        case 'refusal':
          return { text: answer || 'The agent refused to go on.', isError: true, failure: { kind: 'permission' } };
        case 'cancelled':
          return current.cancelling
            ? { text: 'interrupted', isError: true, interrupted: true }
            : { text: 'The agent cancelled the turn.', isError: true, failure: { kind: 'unknown' } };
        default:
          return { text: `${kind} ended the turn for an unknown reason (${String(reason).slice(0, 100)})`, isError: true, failure: { kind: 'unknown' } };
      }
    };

    const failed = (current: Turn, error: unknown): Omit<TurnResult, 'sessionId'> => {
      if (current.violation) return { text: current.violation, isError: true, failure: { kind: 'permission', sessionReusable: true } };
      if (current.cancelling) return { text: 'interrupted', isError: true, interrupted: true };
      if (error instanceof Failure) return { text: error.message, isError: true, failure: error.failure };
      if (error instanceof RpcError && error.code === AUTH_REQUIRED) {
        return {
          text: `${kind} asks for a login: authenticate in a terminal with the CLI's own login command (${error.message})`,
          isError: true,
          failure: { kind: 'permission' },
        };
      }
      return { text: error instanceof Error ? error.message : String(error), isError: true, failure: { kind: 'unknown' } };
    };

    const cancel = (current: Turn) => {
      if (current.cancelling) return;
      current.cancelling = true;
      // The host's requests of the turn expire; the CLI's get `cancelled` as their answer.
      current.withdraw.abort();
      if (current.prompting) write({ method: 'session/cancel', params: { sessionId } });
    };

    const run = async (onEvent: (event: AdapterEvent) => void, prompt: string, attachments: TurnAttachment[] | undefined, command: boolean) => {
      const finished = new Promise<TurnResult>((finish) => {
        turn = {
          onEvent,
          finish,
          prompting: false,
          cancelling: false,
          withdraw: new AbortController(),
          answer: '',
          ids: new Set(),
          sources: new Set(),
          blocks: 0,
          tools: new Map(),
          plans: 0,
        };
      });
      const mine = turn!;
      if (!alive) {
        settle(mine, { text: `${kind} is not running`, isError: true, failure: { kind: 'transport' } });
        return finished;
      }
      try {
        const first = !prepared;
        prepared ??= prepare();
        try {
          await prepared;
        } catch (error) {
          // A process that could not open its session is of no use: the next turn starts another.
          if (turn === mine) settle(mine, failed(mine, error));
          shut(error instanceof Error ? error.message : String(error));
          return finished;
        }
        if (turn !== mine) return finished;
        // Interrupted while it prepared: the prompt never goes.
        if (mine.cancelling) {
          settle(mine, { text: 'interrupted', isError: true, interrupted: true });
          return finished;
        }
        // The mode may have moved between turns: set again, before anything runs.
        if (!first) await holdMode();
        const blocks = await blocksFor(prompt, attachments, command);
        if (turn !== mine) return finished;
        if (mine.cancelling) {
          settle(mine, { text: 'interrupted', isError: true, interrupted: true });
          return finished;
        }
        // Checked again in the same tick as the prompt goes: nothing of the CLI's can come in between.
        if (held !== undefined && (contradicted !== undefined || modeNow() !== held)) {
          const reason = `${kind} is no longer in mode "${held}" (${contradicted ?? (modeNow() === undefined ? 'it says no mode' : `it says "${modeNow()}"`)}); no prompt was sent`;
          settle(mine, { text: reason, isError: true, failure: { kind: 'permission', sessionReusable: true } });
          shut(reason, { kind: 'permission', sessionReusable: true });
          return finished;
        }
        mine.prompting = true;
        if (!command) instructed = true;
        // No deadline of its own (not the preparation's): the engine's turn timeout and interrupt grace end a prompt that never does.
        const result = await send('session/prompt', { sessionId, prompt: blocks }, { limit: null, sending: (promptId) => (mine.promptId = promptId) });
        if (turn === mine) settle(mine, ended(mine, result));
      } catch (error) {
        if (turn === mine) settle(mine, failed(mine, error));
      }
      return finished;
    };

    return {
      get alive() {
        return alive && child.running;
      },
      exited: child.exited,
      pid: child.pid,
      runTurn: (prompt, onEvent, attachments) => run(onEvent, prompt, attachments, false),
      runCommand(text, onEvent) {
        if (!verified.commands) return undefined;
        const name = /^\/(\S+)/.exec(text)?.[1];
        // ACP runs a command as a prompt; only one the CLI listed is one.
        if (!name || !commands.has(name)) return undefined;
        return run(onEvent, text, undefined, true);
      },
      interrupt() {
        if (turn) cancel(turn);
      },
      close() {
        shut('the session was closed');
      },
    };
  }
}

function rpc(requestId: number, method: string, params: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: requestId, method, params };
}

function initializeParams(): Record<string, unknown> {
  // No client capabilities: no files, terminals or questions are served to the agent.
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'staticrelay', title: 'staticRelay', version: VERSION },
  };
}

function versionText(kind: string, version: unknown): string {
  return `${kind} speaks ACP version ${String(version).slice(0, 20)}; staticRelay speaks version ${ACP_PROTOCOL_VERSION}`;
}
