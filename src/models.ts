import type { AgentModel, AgentStatus } from './types.ts';

/** At most this many models are kept of a list: what comes from a CLI is not trusted. */
export const MODEL_LIMIT = 200;
/** Names and descriptions are cut to this many characters, as command descriptions are. */
const TEXT_LIMIT = 200;
/** An id or alias longer than this is dropped, not cut: a cut name names nothing. */
const ID_LIMIT = 200;
/** At most this many aliases and efforts per model, each an id of at most `NAME_LIMIT` characters. */
const LIST_LIMIT = 16;
const NAME_LIMIT = 64;

const cut = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  return value.length > TEXT_LIMIT ? `${value.slice(0, TEXT_LIMIT - 1)}…` : value;
};

const names = (value: unknown, limit: number): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const kept = new Set<string>();
  for (const item of value) {
    if (kept.size >= LIST_LIMIT) break;
    if (typeof item === 'string' && item && item.length <= limit) kept.add(item);
  }
  return [...kept];
};

/**
 * A list of models as the engine keeps it, from whatever an adapter (and so a
 * CLI) gave: entries without a usable id dropped, the same id kept once, texts
 * cut, at most `MODEL_LIMIT` models, at most one default.
 */
export function cleanModels(list: unknown): AgentModel[] {
  if (!Array.isArray(list)) return [];
  const out: AgentModel[] = [];
  const seen = new Set<string>();
  let hasDefault = false;
  for (const raw of list) {
    if (out.length >= MODEL_LIMIT) break;
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const id = entry.id;
    if (typeof id !== 'string' || !id || id.length > ID_LIMIT || seen.has(id)) continue;
    seen.add(id);
    const aliases = names(entry.aliases, ID_LIMIT)?.filter((alias) => alias !== id);
    const efforts = names(entry.efforts, NAME_LIMIT);
    const name = cut(entry.name);
    const description = cut(entry.description);
    const isDefault: boolean = entry.default === true && !hasDefault;
    hasDefault ||= isDefault;
    out.push({
      id,
      ...(aliases?.length ? { aliases } : {}),
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(efforts ? { efforts } : {}),
      ...(isDefault ? { default: true } : {}),
    });
  }
  return out;
}

/**
 * What the catalog says of an agent's model and effort (`AgentStatus`): the
 * model asked for, or the default without one. Both absent without a catalog.
 */
export function knownFlags(
  catalog: AgentModel[] | undefined,
  model: string | undefined,
  effort: unknown,
): Pick<AgentStatus, 'modelKnown' | 'effortKnown'> {
  if (!catalog) return {};
  const entry =
    model === undefined
      ? catalog.find((candidate) => candidate.default)
      : // An exact id comes before any alias: one model may name another as its alias.
        (catalog.find((candidate) => candidate.id === model) ??
        catalog.find((candidate) => candidate.aliases?.includes(model)));
  const modelKnown = model === undefined || entry !== undefined;
  if (typeof effort !== 'string' || !entry?.efforts) return { modelKnown };
  return { modelKnown, effortKnown: entry.efforts.includes(effort) };
}
