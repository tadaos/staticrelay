import type { AdapterCapabilities, McpServer, McpServerState, McpValue, ResolvedMcpServer, ToolRules } from './types.ts';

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
  if (!VARIABLE.test(name)) throw new Error(`${what}.fromEnv must name an environment variable (letters, digits and _), not ${JSON.stringify(name)}`);
}

function checkMap(value: unknown, what: string, key: RegExp, header: boolean): void {
  const map = object(value, what);
  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) throw new Error(`${what} must have at most ${MAX_ENTRIES} entries`);
  for (const name of keys) {
    if (!key.test(name) || name.length > 256) throw new Error(`${what} has an invalid name ${JSON.stringify(name)}`);
    checkValue(map[name], `${what}.${name}`, header);
  }
}

/** Whether `name` is the engine's own server's: in any case, so that no CLI that folds case takes one for the other. */
const isReserved = (name: string, reserved: string) => name.toLowerCase() === reserved.toLowerCase();

function checkServer(name: string, value: unknown, reserved: string): void {
  if (!SERVER_NAME.test(name) || name.length > MAX_MCP_NAME) {
    throw new Error(`invalid MCP server name ${JSON.stringify(name)}: letters, digits, _ and - only, up to ${MAX_MCP_NAME}`);
  }
  if (isReserved(name, reserved)) throw new Error(`"${name}" is the name of the engine's own MCP server; choose another`);
  const what = `mcpServers.${name}`;
  const server = object(value, what);
  if (server.type === 'stdio') {
    onlyKeys(server, ['type', 'command', 'args', 'env'], what);
    text(server.command, `${what}.command`, { lines: false });
    if (server.args !== undefined) {
      if (!Array.isArray(server.args)) throw new Error(`${what}.args must be a list of strings, not ${kind(server.args)}`);
      if (server.args.length > MAX_ENTRIES) throw new Error(`${what}.args must have at most ${MAX_ENTRIES} entries`);
      server.args.forEach((arg, index) => text(arg, `${what}.args[${index}]`, { empty: true }));
    }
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

/**
 * Whether a tool name of a CLI names a tool of the engine's own server, as both
 * CLIs name MCP tools (`mcp__<server>__<tool>`), the server itself included.
 */
const namesReserved = (entry: string, reserved: string) =>
  new RegExp(`^mcp__${reserved}(?:__|$|\\()`, 'i').test(entry);

function checkDeny(value: unknown, reserved: string): void {
  if (!Array.isArray(value)) throw new Error(`tools.deny must be a list of strings, not ${kind(value)}`);
  if (value.length > MAX_DENIED) throw new Error(`tools.deny must have at most ${MAX_DENIED} entries`);
  for (const entry of value) {
    const name = text(entry, 'an entry of tools.deny', { lines: false });
    if (name.length > MAX_TOOL) throw new Error(`an entry of tools.deny must have at most ${MAX_TOOL} characters`);
    if (name.startsWith('mcp:')) {
      const [server = '', tool, ...rest] = name.slice(4).split(':');
      if (!SERVER_NAME.test(server) || rest.length > 0 || (tool !== undefined && !TOOL_NAME.test(tool))) {
        throw new Error(`tools.deny has ${JSON.stringify(name)}; write mcp:<server> or mcp:<server>:<tool>`);
      }
      if (isReserved(server, reserved)) {
        throw new Error(`tools.deny has ${JSON.stringify(name)}: the tools of the engine's own MCP server cannot be turned off`);
      }
    } else {
      // A CLI's own name, never one that reads as an option of its command line.
      if (!/^[A-Za-z]/.test(name)) throw new Error(`tools.deny has ${JSON.stringify(name)}; a tool's name starts with a letter`);
      if (namesReserved(name, reserved)) {
        throw new Error(`tools.deny has ${JSON.stringify(name)}: the tools of the engine's own MCP server cannot be turned off`);
      }
    }
  }
}

/**
 * Throws, saying why, when what an agent says of MCP is not well formed, names
 * the engine's own server (`reserved`) or its tools, or asks for what the
 * adapter does not declare (`capabilities`).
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
      checkDeny(given.deny, reserved);
      if ((given.deny as string[]).length > 0 && !capabilities?.toolDeny) throw new Error('this adapter cannot turn tools off (tools.deny)');
    }
  }
}

/** A value as the session gets it; undefined when its variable is not set. */
const resolved = (value: McpValue, env: NodeJS.ProcessEnv): string | undefined =>
  typeof value === 'string' ? value : env[value.fromEnv];

/**
 * The servers with every `{ fromEnv }` read from `env`, and the values read
 * (what must never reach the state). Throws naming the server and the variable
 * (never a value) when one is not set.
 */
export function resolveMcp(
  servers: Record<string, McpServer>,
  env: NodeJS.ProcessEnv,
): { servers: Record<string, ResolvedMcpServer>; secrets: string[] } {
  const secrets: string[] = [];
  const map = (values: Record<string, McpValue> | undefined, what: string): Record<string, string> | undefined => {
    if (!values) return undefined;
    return Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const found = resolved(value, env);
        if (found === undefined) {
          const variable = (value as { fromEnv: string }).fromEnv;
          throw new MissingVariable(`${what} ${key} takes its value from the environment variable ${variable}, which is not set in the engine's environment`);
        }
        if (typeof value !== 'string' && found !== '') secrets.push(found);
        return [key, found];
      }),
    );
  };
  const out: Record<string, ResolvedMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.type === 'stdio') {
      const env = map(server.env, `the MCP server "${name}": its variable`);
      out[name] = { type: 'stdio', command: server.command, ...(server.args ? { args: [...server.args] } : {}), ...(env ? { env } : {}) };
    } else {
      const headers = map(server.headers, `the MCP server "${name}": its header`);
      out[name] = { type: 'http', url: server.url, ...(headers ? { headers } : {}) };
    }
  }
  return { servers: out, secrets };
}

/** A variable `{ fromEnv }` names is not set. */
export class MissingVariable extends Error {}

/** `text` with every one of `secrets` in it replaced. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  // Longest first: a secret that contains another is replaced whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join('[secret]');
  return out;
}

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
 * not trusted, so the list, the names and the errors are bounded, anything
 * that is not a server state is left out, and the values read for the session
 * never pass. Undefined for anything that is not a list.
 */
export function cleanStates(value: unknown, secrets: readonly string[]): McpServerState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: McpServerState[] = [];
  for (const entry of value) {
    if (out.length >= MAX_STATES) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, status, error } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !name || typeof status !== 'string' || !STATES.has(status)) continue;
    out.push({
      name: cut(scrub(name, secrets), MAX_STATE_NAME),
      status: status as McpServerState['status'],
      ...(typeof error === 'string' && error ? { error: cut(scrub(error, secrets), MAX_ERROR) } : {}),
    });
  }
  return out;
}
