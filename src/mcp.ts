import type {
  AdapterCapabilities,
  AdapterEvent,
  AgentStatus,
  ChildRules,
  McpServer,
  McpServerState,
  McpValue,
  ResolvedMcpServer,
  ToolRules,
  UserAnswers,
  UserQuestion,
} from './types.ts';

/** What an agent says of MCP: its own servers, whether the user's count, and the tools it does without. */
export interface McpSettings {
  mcpServers?: Record<string, McpServer>;
  userMcp?: boolean;
  tools?: ToolRules;
}

/** Most servers of one agent, entries of a server's lists and maps, and tools turned off. */
export const MAX_MCP_SERVERS = 32;
const MAX_ENTRIES = 256;
const MAX_DENIED = 256;
/** Longest server name, and longest tool name in `tools.deny`. */
export const MAX_MCP_NAME = 64;
const MAX_TOOL = 200;
/** Longest command, URL, argument or value. */
const MAX_TEXT = 8192;

/** Server names: what both CLIs take in a config key and a tool name, unquoted. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** An HTTP header's name (a token of RFC 9110). */
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A tool of an MCP server, as `mcp:<server>:<tool>` names it. */
const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * The tools of the engine's own server (`src/bridge.ts`). An entry of
 * `tools.deny` may name one of them (`mcp:<engine's server>:<tool>`): the
 * engine itself then keeps it from the agent. No entry may cover them
 * otherwise (the whole server, a wildcard). A test keeps the list in step with
 * the bridge.
 */
export const ENGINE_TOOLS: readonly string[] = [
  'list_agents',
  'ask',
  'send',
  'list_models',
  'delegate',
  'task_status',
  'task_cancel',
  'schedule_message',
  'list_schedules',
  'cancel_schedule',
  'request_secret',
  'submit_output',
];

/** Names that a plain object takes for something else: they never get through as keys. */
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

const kind = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value);

function text(value: unknown, what: string, options: { empty?: boolean; lines?: boolean } = {}): string {
  if (typeof value !== 'string') throw new Error(`${what} must be a string, not ${kind(value)}`);
  if (!options.empty && value === '') throw new Error(`${what} must not be empty`);
  if (value.length > MAX_TEXT) throw new Error(`${what} must have at most ${MAX_TEXT} characters`);
  if (value.includes('\0')) throw new Error(`${what} must not contain a NUL character`);
  if (options.lines === false && /[\r\n]/.test(value)) throw new Error(`${what} must be on one line`);
  return value;
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what} must be an object, not ${kind(value)}`);
  }
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, keys: string[], what: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new Error(`${what} has an unknown field ${JSON.stringify(extra)}; it takes ${keys.join(', ')}`);
}

/** A value of `env` or `headers`: a text, or `{ fromEnv }` naming a variable of the engine's environment. */
function checkValue(value: unknown, what: string, header: boolean): void {
  if (typeof value === 'string') {
    text(value, what, { empty: true, lines: !header ? undefined : false });
    return;
  }
  const given = object(value, `${what} (a text or { fromEnv })`);
  onlyKeys(given, ['fromEnv'], what);
  const name = text(given.fromEnv, `${what}.fromEnv`);
  if (!VARIABLE.test(name) || FORBIDDEN.has(name)) throw new Error(`${what}.fromEnv must name an environment variable (letters, digits and _), not ${JSON.stringify(name)}`);
}

/** A list of texts, every position filled: what is checked is what goes on. */
function texts(value: unknown, what: string, max: number, options: { empty?: boolean; lines?: boolean } = {}): string[] {
  if (!Array.isArray(value)) throw new Error(`${what} must be a list of strings, not ${kind(value)}`);
  if (value.length > max) throw new Error(`${what} must have at most ${max} entries`);
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) throw new Error(`${what}[${index}] is missing`);
    text(value[index], `${what}[${index}]`, options);
  }
  return value as string[];
}

function checkMap(value: unknown, what: string, key: RegExp, header: boolean): void {
  const map = object(value, what);
  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) throw new Error(`${what} must have at most ${MAX_ENTRIES} entries`);
  for (const name of keys) {
    if (!key.test(name) || name.length > 256 || FORBIDDEN.has(name)) throw new Error(`${what} has an invalid name ${JSON.stringify(name)}`);
    checkValue(map[name], `${what}.${name}`, header);
  }
}

/** Whether `name` is the engine's own server's: in any case, so that no CLI that folds case takes one for the other. */
const isReserved = (name: string, reserved: string) => name.toLowerCase() === reserved.toLowerCase();

function checkServer(name: string, value: unknown, reserved: string): void {
  // No "__": it separates a server from its tool in the names the CLIs give MCP tools.
  if (!SERVER_NAME.test(name) || name.length > MAX_MCP_NAME || name.includes('__') || FORBIDDEN.has(name)) {
    throw new Error(
      `invalid MCP server name ${JSON.stringify(name)}: letters, digits, _ and - only, up to ${MAX_MCP_NAME}, without "__" (and not __proto__, constructor or prototype)`,
    );
  }
  if (isReserved(name, reserved)) throw new Error(`"${name}" is the name of the engine's own MCP server; choose another`);
  const what = `mcpServers.${name}`;
  const server = object(value, what);
  if (server.type === 'stdio') {
    onlyKeys(server, ['type', 'command', 'args', 'env'], what);
    text(server.command, `${what}.command`, { lines: false });
    if (server.args !== undefined) texts(server.args, `${what}.args`, MAX_ENTRIES, { empty: true });
    if (server.env !== undefined) checkMap(server.env, `${what}.env`, VARIABLE, false);
  } else if (server.type === 'http') {
    onlyKeys(server, ['type', 'url', 'headers'], what);
    const url = text(server.url, `${what}.url`, { lines: false });
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${what}.url is not a URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`${what}.url must be http or https`);
    if (server.headers !== undefined) checkMap(server.headers, `${what}.headers`, HEADER, true);
  } else {
    throw new Error(`${what}.type must be "stdio" or "http", not ${JSON.stringify(server.type) ?? 'absent'}`);
  }
}

/** What an entry of `tools.deny` turns off of an MCP server. */
export interface McpTarget {
  server: string;
  /** Absent: every tool of the server. */
  tool?: string;
}

const ambiguous = (entry: string) =>
  new Error(
    `tools.deny has ${JSON.stringify(entry)}, which is ambiguous: "__" and ":" only separate a server from its tool; write mcp:<server> or mcp:<server>:<tool>`,
  );

/**
 * The MCP server and tool an entry names, in either form (`mcp:<server>:<tool>`,
 * or the CLIs' `mcp__<server>__<tool>`); undefined for a tool of the CLI itself
 * and for a pattern. Throws when the entry could be read in more than one way,
 * so that two different entries never give one name.
 */
export function mcpTarget(entry: string, declared?: readonly string[]): McpTarget | undefined {
  let parts: string[];
  // A rule in parentheses (Claude's) is not part of the name: the name alone is read.
  const base = entry.replace(/\(.*\)$/s, '');
  if (base.startsWith('mcp:')) parts = base.slice(4).split(':');
  else if (/^mcp__/i.test(base) && !/[*?]/.test(base)) {
    const rest = base.slice(5);
    // The server is the prefix: read by the servers the agent declares, a "_" next to the separator is no doubt.
    // Only readings the grammar allows count: the tool, if any, is a name without "__".
    const owners = (declared ?? []).filter((server) => {
      if (rest === server) return true;
      if (!rest.startsWith(`${server}__`)) return false;
      const tool = rest.slice(server.length + 2);
      return TOOL_NAME.test(tool) && !tool.includes('__');
    });
    if (owners.length > 1) {
      throw new Error(
        `tools.deny has ${JSON.stringify(entry)}, which names a tool of more than one of the agent's MCP servers (${owners.join(', ')}); write mcp:<server>:<tool>`,
      );
    }
    const owner = owners[0];
    parts = owner === undefined ? rest.split('__') : rest === owner ? [owner] : [owner, rest.slice(owner.length + 2)];
  } else return undefined;
  if (parts.length > 2) throw ambiguous(entry);
  const [server = '', tool] = parts;
  if (!SERVER_NAME.test(server) || (tool !== undefined && !TOOL_NAME.test(tool))) {
    throw new Error(`tools.deny has ${JSON.stringify(entry)}; write mcp:<server> or mcp:<server>:<tool>`);
  }
  if (server.includes('__') || tool?.includes('__')) throw ambiguous(entry);
  return { server, ...(tool !== undefined ? { tool } : {}) };
}

/** The name the CLIs give an MCP target: `mcp__<server>` or `mcp__<server>__<tool>`. */
export const nativeName = (target: McpTarget) => `mcp__${target.server}${target.tool !== undefined ? `__${target.tool}` : ''}`;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a name as a CLI takes it (a rule in parentheses aside, a `*` as a
 * wildcard) is, or covers, the engine's own server or one of its tools. Case is
 * not trusted to tell them apart.
 */
export function coversEngine(name: string, reserved: string): boolean {
  const base = name.replace(/\(.*\)$/s, '').toLowerCase();
  const server = `mcp__${reserved.toLowerCase()}`;
  const engine = [server, ...ENGINE_TOOLS.map((tool) => `${server}__${tool}`)];
  if (base.includes('*')) {
    const pattern = new RegExp(`^${base.split('*').map(escaped).join('.*')}$`);
    return engine.some((tool) => pattern.test(tool));
  }
  return base === server || base.startsWith(`${server}__`);
}

/**
 * The tool of the engine's own server (`reserved`) that an entry names exactly,
 * as `mcp:<server>:<tool>` or `mcp__<server>__<tool>`: one the engine keeps
 * from the agent itself. Undefined for any other entry. Never throws.
 */
export function engineTool(entry: string, reserved: string): string | undefined {
  if (typeof entry !== 'string' || /[()*?]/.test(entry)) return undefined;
  let target: McpTarget | undefined;
  try {
    target = mcpTarget(entry);
  } catch {
    return undefined;
  }
  // The server's name as it is: a name that differs in case is refused where the entry is checked.
  if (!target || target.server !== reserved || target.tool === undefined) return undefined;
  return ENGINE_TOOLS.includes(target.tool) ? target.tool : undefined;
}

/**
 * The entries of a `tools.deny` apart: the tools of the engine's own server
 * they name (which the engine keeps from the agent), and the rest, which goes
 * to the CLI.
 */
export function splitDeny(deny: readonly string[] | undefined, reserved: string): { engine: string[]; cli: string[] } {
  const engine: string[] = [];
  const cli: string[] = [];
  for (const entry of deny ?? []) {
    const tool = engineTool(entry, reserved);
    if (tool === undefined) cli.push(entry);
    else if (!engine.includes(tool)) engine.push(tool);
  }
  return { engine, cli };
}

function checkDeny(value: unknown, reserved: string, declared: readonly string[], what = 'tools.deny'): string[] {
  const entries = texts(value, what, MAX_DENIED, { lines: false });
  for (const name of entries) {
    if (name.length > MAX_TOOL) throw new Error(`an entry of ${what} must have at most ${MAX_TOOL} characters`);
    // One tool of the engine's own server, named exactly: the engine keeps it from the agent, whatever its CLI does.
    if (engineTool(name, reserved) !== undefined) continue;
    const target = mcpTarget(name, declared);
    // Checked on what goes to the CLI: the name an entry turns into, never the entry as written.
    if (coversEngine(target ? nativeName(target) : name, reserved)) {
      throw new Error(
        `${what} has ${JSON.stringify(name)}: of the engine's own MCP server only single tools can be turned off, each by its name (mcp:${reserved}:<tool>, one of ${ENGINE_TOOLS.join(', ')})`,
      );
    }
    // A CLI's own name, never one that reads as an option of its command line.
    if (!target && !/^[A-Za-z]/.test(name)) throw new Error(`${what} has ${JSON.stringify(name)}; a tool's name starts with a letter`);
  }
  return entries;
}

/** Most kinds of adapter an agent may create children on, besides its own. */
const MAX_CHILD_ADAPTERS = 16;
const ADAPTER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Throws, saying why, when the rules an agent gives for the agents it creates
 * are not well formed, or name tools its adapter cannot turn off.
 */
export function checkChildRules(
  rules: unknown,
  settings: McpSettings,
  capabilities: AdapterCapabilities | undefined,
  reserved: string,
): void {
  const given = object(rules, 'children');
  onlyKeys(given, ['mcpServers', 'deny', 'adapters'], 'children');
  if (given.mcpServers !== undefined && typeof given.mcpServers !== 'boolean') {
    throw new Error(`children.mcpServers must be true or false, not ${kind(given.mcpServers)}`);
  }
  if (given.deny !== undefined) {
    const servers = settings.mcpServers && typeof settings.mcpServers === 'object' ? Object.keys(settings.mcpServers) : [];
    const deny = checkDeny(given.deny, reserved, servers, 'children.deny');
    if (splitDeny(deny, reserved).cli.length > 0 && !capabilities?.toolDeny) {
      throw new Error('this adapter cannot turn tools off (children.deny); only tools of the engine\'s own MCP server can be named');
    }
  }
  if (given.adapters !== undefined) {
    const adapters = texts(given.adapters, 'children.adapters', MAX_CHILD_ADAPTERS, { lines: false });
    for (const name of adapters) {
      if (!ADAPTER_NAME.test(name) || FORBIDDEN.has(name)) throw new Error(`children.adapters has an invalid adapter name ${JSON.stringify(name)}`);
    }
  }
}

/**
 * The MCP part of what a child of an agent runs with: the agent's own
 * (`above`), changed by the rules it gives for its children. Without its
 * servers, the entries that turn off tools of those servers stay: a server of
 * the same name may still reach the child (one the user configured in the
 * CLI), and what the parent does without, the child does without. A CLI that
 * cannot turn off a tool of a server it was not given refuses such a child.
 */
export function childMcp(above: McpSettings, rules: ChildRules | undefined): McpSettings {
  const out: McpSettings = {
    ...(above.mcpServers !== undefined ? { mcpServers: above.mcpServers } : {}),
    ...(above.userMcp !== undefined ? { userMcp: above.userMcp } : {}),
    ...(above.tools !== undefined ? { tools: above.tools } : {}),
  };
  if (!rules) return out;
  if (rules.mcpServers === false) delete out.mcpServers;
  if (rules.deny?.length) out.tools = { ...above.tools, deny: [...new Set([...(above.tools?.deny ?? []), ...rules.deny])] };
  return out;
}

/**
 * Throws, saying why, when what an agent says of MCP is not well formed, names
 * the engine's own server (`reserved`) or covers its tools otherwise than one
 * by one, or asks for what the adapter does not declare (`capabilities`).
 */
export function checkMcp(settings: McpSettings, capabilities: AdapterCapabilities | undefined, reserved: string): void {
  const { mcpServers, userMcp, tools } = settings;
  if (mcpServers !== undefined) {
    const servers = object(mcpServers, 'mcpServers');
    const names = Object.keys(servers);
    if (names.length > MAX_MCP_SERVERS) throw new Error(`mcpServers must have at most ${MAX_MCP_SERVERS} servers`);
    for (const name of names) {
      checkServer(name, servers[name], reserved);
      const type = (servers[name] as McpServer).type;
      if (!capabilities?.mcp?.[type]) throw new Error(`mcpServers.${name} is a ${type} server, which this adapter does not take`);
    }
  }
  if (userMcp !== undefined) {
    if (typeof userMcp !== 'boolean') throw new Error(`userMcp must be true or false, not ${kind(userMcp)}`);
    if (!userMcp && !capabilities?.mcp?.userMcp) {
      throw new Error("userMcp: false is not offered by this adapter: its CLI cannot leave the user's own MCP servers out");
    }
  }
  if (tools !== undefined) {
    const given = object(tools, 'tools');
    onlyKeys(given, ['deny'], 'tools');
    if (given.deny !== undefined) {
      const deny = checkDeny(given.deny, reserved, mcpServers && typeof mcpServers === 'object' ? Object.keys(mcpServers) : []);
      // The engine keeps its own tools from the agent by itself: only what goes to the CLI needs the CLI to do it.
      if (splitDeny(deny, reserved).cli.length > 0 && !capabilities?.toolDeny) throw new Error('this adapter cannot turn tools off (tools.deny)');
    }
  }
}

/** A value as the session gets it; undefined when its variable is not set. */
const resolved = (value: McpValue, env: NodeJS.ProcessEnv): string | undefined => {
  if (typeof value === 'string') return value;
  // Only a variable that is set: never what the object inherits (`hasOwnProperty`, `toString`).
  const found = Object.hasOwn(env, value.fromEnv) ? env[value.fromEnv] : undefined;
  return typeof found === 'string' ? found : undefined;
};

/**
 * The servers with every `{ fromEnv }` read from `env`, and the values read
 * (what must never reach the state). Throws `EnvironmentProblem`, naming the
 * server, the field and the variable (never a value), when one is not set, or
 * when a header would not stay on its line. Maps have no prototype: every key
 * checked arrives as a key.
 */
export function resolveMcp(
  servers: Record<string, McpServer>,
  env: NodeJS.ProcessEnv,
): { servers: Record<string, ResolvedMcpServer>; secrets: string[] } {
  const secrets: string[] = [];
  const map = (values: Record<string, McpValue> | undefined, what: string, header: boolean): Record<string, string> | undefined => {
    if (!values) return undefined;
    const out: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(values)) {
      const found = resolved(value, env);
      const variable = typeof value === 'string' ? undefined : value.fromEnv;
      if (found === undefined) {
        throw new EnvironmentProblem(`${what} ${key} takes its value from the environment variable ${variable}, which is not set in the engine's environment`);
      }
      if (variable !== undefined && header && /[\r\n\0]/.test(found)) {
        throw new EnvironmentProblem(`${what} ${key} takes its value from the environment variable ${variable}, which has a line break, not allowed in a header`);
      }
      if (variable !== undefined && found !== '') secrets.push(found);
      out[key] = found;
    }
    return out;
  };
  const out: Record<string, ResolvedMcpServer> = Object.create(null);
  for (const [name, server] of Object.entries(servers)) {
    if (server.type === 'stdio') {
      const env = map(server.env, `the MCP server "${name}": its variable`, false);
      out[name] = { type: 'stdio', command: server.command, ...(server.args ? { args: [...server.args] } : {}), ...(env ? { env } : {}) };
    } else {
      const headers = map(server.headers, `the MCP server "${name}": its header`, true);
      out[name] = { type: 'http', url: server.url, ...(headers ? { headers } : {}) };
    }
  }
  return { servers: out, secrets };
}

/** A variable `{ fromEnv }` names is not set, or its value cannot be used where it goes. */
export class EnvironmentProblem extends Error {}

/** Values shorter than this are replaced only as whole words: anywhere else they would wreck the text. */
const SHORT = 4;

/**
 * The forms in which a value can come back in a text: as it is, as the content
 * of a JSON string (what `JSON.stringify` makes of it, without the quotes) and
 * encoded for a URL.
 */
export const secretForms = (value: string): string[] => [
  ...new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]),
];

/**
 * What replaces, in one pass over a text, every form of every one of
 * `secrets` (the longest first, so that no value changes the marker put for
 * another). Empty values are left alone; short ones only go as whole words.
 */
export function scrubber(secrets: readonly string[]): (text: string) => string {
  const entries = new Map<string, boolean>();
  for (const secret of secrets) {
    if (secret === '') continue;
    for (const form of secretForms(secret)) entries.set(form, (entries.get(form) ?? true) && secret.length < SHORT);
  }
  if (entries.size === 0) return (text) => text;
  const pattern = [...entries]
    .sort(([a], [b]) => b.length - a.length)
    .map(([form, short]) => (short ? `(?<![A-Za-z0-9])${escaped(form)}(?![A-Za-z0-9])` : escaped(form)))
    .join('|');
  const matcher = new RegExp(pattern, 'g');
  return (text) => text.replace(matcher, '[secret]');
}

/**
 * `value` with `hide` applied to every text in it, at any depth, the keys of
 * objects included: what a session hands the engine, cleaned in one place.
 */
export function scrubDeep<T>(value: T, hide: (text: string) => string): T {
  const clean = (inner: unknown): unknown =>
    typeof inner === 'string'
      ? hide(inner)
      : Array.isArray(inner)
        ? inner.map(clean)
        : inner && typeof inner === 'object'
          ? Object.fromEntries(Object.entries(inner).map(([key, item]) => [hide(key), clean(item)]))
          : inner;
  return clean(value) as T;
}

/** `text` with every form of every one of `secrets` in it replaced (`scrubber`). */
export const scrub = (text: string, secrets: readonly string[]): string => scrubber(secrets)(text);

/** Most servers a status lists, and the longest name and error it keeps of each. */
const MAX_STATES = 64;
const MAX_STATE_NAME = 128;
const MAX_ERROR = 500;
const STATES = new Set(['starting', 'ready', 'failed']);

/** `text` cut to `max` characters, never inside a pair of surrogates, marked where it was cut. */
function cut(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * The servers a CLI reported, as the status keeps them: what the CLI says is
 * not trusted, so the list, the names and the errors are bounded and anything
 * that is not a server state is left out. The state and the type are checked
 * on what the CLI said and kept as they are; the name of a server the agent
 * declared is the agent's and kept too; any other text is free text: `hide`
 * runs on it once, before it is cut. Undefined for anything that is not a list.
 */
export function cleanStates(
  value: unknown,
  hide: (text: string) => string,
  declared: readonly string[] = [],
): McpServerState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: McpServerState[] = [];
  for (const entry of value) {
    if (out.length >= MAX_STATES) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, status, error } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !name || typeof status !== 'string' || !STATES.has(status)) continue;
    out.push({
      name: declared.includes(name) ? name : cut(hide(name), MAX_STATE_NAME),
      status: status as McpServerState['status'],
      ...(typeof error === 'string' && error ? { error: cut(hide(error), MAX_ERROR) } : {}),
    });
  }
  return out;
}

/**
 * A status of a session as it is stored: the modes are control fields, kept as
 * they are (the engine checks them); the servers go through `cleanStates`; every
 * other text, at any depth (a field added later included), through `hide`, once.
 */
export function publishedStatus(
  status: Partial<AgentStatus>,
  hide: (text: string) => string,
  declared: readonly string[],
): Partial<AgentStatus> {
  const { mode, interaction, mcp, ...rest } = status;
  const out: Partial<AgentStatus> = scrubDeep(rest, hide);
  if ('mode' in status) out.mode = mode;
  if ('interaction' in status) out.interaction = interaction;
  if ('mcp' in status) {
    const states = mcp === undefined ? undefined : cleanStates(mcp, hide, declared);
    if (mcp === undefined || states) out.mcp = states;
  }
  return out;
}

/** A notice of a turn as it is stored: its text and its code are free text of the CLI. */
export function publishedNotice<T extends Extract<AdapterEvent, { type: 'notice' }>>(event: T, hide: (text: string) => string): T {
  return { ...event, text: hide(event.text), ...(event.code !== undefined ? { code: hide(event.code) } : {}) };
}

/**
 * Questions as they are published, and how to turn an answer given to them back
 * into one for the questions the session asked. Ids and option labels are
 * matched by position; ids that come out the same once hidden are told apart by
 * their position, so that no answer can be read two ways. A free text the user
 * wrote stays as written.
 */
export function publishedQuestions(
  questions: UserQuestion[],
  hide: (text: string) => string,
): { questions: UserQuestion[]; original: (answers: UserAnswers | undefined) => UserAnswers | undefined } {
  const ids = questions.map((question) => hide(question.id));
  const shownIds = ids.map((id, index) => (ids.indexOf(id) !== index || ids.lastIndexOf(id) !== index ? `${id}#${index + 1}` : id));
  const shown = questions.map((question, index): UserQuestion => {
    const labels = question.options.map((option) => hide(option.label));
    const unique = labels.map((label, at) => (labels.indexOf(label) !== at || labels.lastIndexOf(label) !== at ? `${label}#${at + 1}` : label));
    return {
      ...question,
      id: shownIds[index]!,
      ...(question.header !== undefined ? { header: hide(question.header) } : {}),
      question: hide(question.question),
      options: question.options.map((option, at) => ({
        ...option,
        label: unique[at]!,
        ...(option.description !== undefined ? { description: hide(option.description) } : {}),
      })),
    };
  });
  const original = (answers: UserAnswers | undefined): UserAnswers | undefined => {
    if (answers === undefined) return undefined;
    const out: UserAnswers = {};
    for (const [id, chosen] of Object.entries(answers)) {
      const index = shownIds.indexOf(id);
      if (index < 0) continue;
      const question = shown[index]!;
      out[questions[index]!.id] = (Array.isArray(chosen) ? chosen : []).map((label) => {
        const at = question.options.findIndex((option) => option.label === label);
        return at < 0 ? label : questions[index]!.options[at]!.label;
      });
    }
    return out;
  };
  return { questions: shown, original };
}
