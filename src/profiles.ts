import { AcpAdapter, checkProfile } from './adapters/acp.ts';
import { ClaudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import type { AgentAdapter } from './types.ts';

/** The adapters every host has, by name. */
export const NATIVE_ADAPTERS: Readonly<Record<string, () => AgentAdapter>> = {
  claude: () => new ClaudeAdapter(),
  codex: () => new CodexAdapter(),
};

/**
 * The adapters a host offers: the native ones and one per ACP profile of its
 * configuration (`acpAdapters`, by name). Throws, naming what is wrong, for a
 * profile that is not valid or whose command cannot be started without a shell.
 */
export function adapterRegistry(acpAdapters: unknown): Record<string, () => AgentAdapter> {
  const registry: Record<string, () => AgentAdapter> = { ...NATIVE_ADAPTERS };
  if (acpAdapters === undefined) return registry;
  if (typeof acpAdapters !== 'object' || acpAdapters === null || Array.isArray(acpAdapters)) {
    throw new Error('acpAdapters must be an object of profiles by name');
  }
  for (const [name, profile] of Object.entries(acpAdapters)) {
    checkProfile(name, profile);
    // Made once now: a command that cannot start says so at the start, not at the first turn.
    new AcpAdapter(name, profile);
    registry[name] = () => new AcpAdapter(name, profile);
  }
  return registry;
}
