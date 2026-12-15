/**
 * A small JSON Schema checker for structured output: the subset that matters
 * for "answer in this shape", written here so as not to depend on a library.
 * Schemas come from clients and values from agents: every walk is bounded.
 */

/** A JSON Schema, as an object. Only the keywords in `KEYWORDS` (and annotations) are taken. */
export type JsonSchema = { [keyword: string]: unknown };

/** The most bytes a schema, or a value handed to `submit_output`, may take as JSON. */
export const MAX_SCHEMA_BYTES = 256 * 1024;
export const MAX_OUTPUT_BYTES = 256 * 1024;
/** How deep schemas may nest within one another. */
const MAX_SCHEMA_DEPTH = 32;
/** How deep a value may nest; deeper ones are refused before they are checked. */
const MAX_VALUE_DEPTH = 64;
/** The most problems one check reports. */
const MAX_PROBLEMS = 10;
/**
 * The most work one check does: every (schema, value) pair visited, every node
 * an equality compares, every `enum` option and `required` name looked at.
 */
const MAX_STEPS = 200_000;
/** How much of a value (of the schema or of the data) a message repeats. */
const SHOWN = 80;
/** The most characters of one problem. */
const MAX_PROBLEM_LENGTH = 300;

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const;
type TypeName = (typeof TYPES)[number];

/** Keywords that check something. */
const KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'anyOf',
]);
/** Keywords that only describe: taken and ignored. */
const ANNOTATIONS = new Set(['title', 'description', '$schema', '$comment', 'default', 'examples']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value for a message: as JSON, cut short. */
export function shown(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  const chars = Array.from(text);
  return chars.length > SHOWN ? `${chars.slice(0, SHOWN).join('')}…` : text;
}

const pathOf = (path: string, key: string) => (/^[A-Za-z_$][\w$]{0,79}$/.test(key) ? `${path}.${key}` : `${path}[${shown(key)}]`);

/** UTF-8 bytes of `value` as JSON; undefined when it is not JSON. */
export function jsonBytes(value: unknown): number | undefined {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : Buffer.byteLength(text, 'utf8');
  } catch {
    return undefined;
  }
}

/** How deep `value` nests, stopping once past `limit`. */
function depthOf(value: unknown, limit: number, budget: Budget, depth = 0): number {
  if (--budget.steps < 0 || depth > limit || typeof value !== 'object' || value === null) return depth;
  let deepest = depth;
  const inners = Array.isArray(value) ? value : keysOf(value, budget).map((key) => (value as Record<string, unknown>)[key]);
  for (const inner of inners) {
    if (budget.steps < 0) return deepest;
    deepest = Math.max(deepest, depthOf(inner, limit, budget, depth + 1));
    if (deepest > limit) return deepest;
  }
  return deepest;
}

/**
 * Checks `schema` and returns the copy of it that counts from then on: a deep
 * copy through JSON, so that what the caller changes afterwards changes nothing.
 * Throws, saying where and why, unless it is one this checker takes in full: an
 * object made only of the supported keywords (and annotations), at most 256 KiB
 * as JSON and 32 schemas deep.
 */
export function checkSchema(schema: unknown): JsonSchema {
  let text: string | undefined;
  try {
    text = JSON.stringify(schema);
  } catch {
    text = undefined;
  }
  if (text === undefined) throw new Error('outputSchema must be JSON');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_SCHEMA_BYTES) throw new Error(`outputSchema takes ${bytes} bytes; the most is ${MAX_SCHEMA_BYTES}`);
  // As it came, before the copy: JSON would turn a number that is not finite into null unseen.
  const broken = notJson(schema, '$', { steps: Number.POSITIVE_INFINITY, keys: new WeakMap() });
  if (broken) throw new Error(`outputSchema at ${shortPath(broken.path, broken.why)}: ${broken.why}`);
  // Checked as it will be kept: a key like "__proto__" is an own key here, and refused as one.
  const copy: unknown = JSON.parse(text);
  walk(copy, '$', 0);
  // Frozen all the way down: what the engine hands out (a record, an event) cannot change the copy that counts.
  return deepFreeze(copy) as JsonSchema;
}

function deepFreeze(value: unknown): unknown {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** `path` cut in the middle so that `outputSchema at <path>: <why>` fits a problem's length; `why` stays whole. */
function shortPath(path: string, why: string): string {
  const room = Math.max(20, MAX_PROBLEM_LENGTH - why.length - 'outputSchema at : '.length);
  const chars = Array.from(path);
  if (chars.length <= room) return path;
  const half = Math.floor((room - 1) / 2);
  return `${chars.slice(0, half).join('')}…${chars.slice(chars.length - half).join('')}`;
}

function walk(schema: unknown, path: string, depth: number): void {
  const fail = (why: string): never => {
    throw new Error(`outputSchema at ${shortPath(path, why)}: ${why}`);
  };
  if (depth > MAX_SCHEMA_DEPTH) fail(`schemas nest more than ${MAX_SCHEMA_DEPTH} deep`);
  if (!isObject(schema)) fail('a schema must be an object');
  const s = schema as Record<string, unknown>;
  for (const key of Object.keys(s)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) fail(`the keyword ${shown(key)} is not supported`);
  }
  const has = (key: string) => Object.hasOwn(s, key);
  if (has('type')) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (types.length === 0 || !types.every((type) => TYPES.includes(type as TypeName))) {
      fail(`type must be one of ${TYPES.join(', ')}, or a list of them`);
    }
  }
  if (has('properties')) {
    if (!isObject(s.properties)) fail('properties must be an object');
    for (const [key, inner] of Object.entries(s.properties as object)) walk(inner, `${path}.properties${pathOf('', key)}`, depth + 1);
  }
  if (has('required') && (!Array.isArray(s.required) || !s.required.every((key) => typeof key === 'string'))) {
    fail('required must be a list of property names');
  }
  if (has('additionalProperties') && typeof s.additionalProperties !== 'boolean') {
    fail('additionalProperties must be true or false');
  }
  if (has('items')) walk(s.items, `${path}.items`, depth + 1);
  if (has('enum') && (!Array.isArray(s.enum) || s.enum.length === 0)) fail('enum must be a list with at least one value');
  for (const key of ['minimum', 'maximum'] as const) {
    if (has(key) && (typeof s[key] !== 'number' || !Number.isFinite(s[key]))) fail(`${key} must be a number`);
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (has(key) && (!Number.isInteger(s[key]) || (s[key] as number) < 0)) fail(`${key} must be a whole number, 0 or more`);
  }
  if (has('anyOf')) {
    if (!Array.isArray(s.anyOf) || s.anyOf.length === 0) fail('anyOf must be a list with at least one schema');
    (s.anyOf as unknown[]).forEach((inner, i) => walk(inner, `${path}.anyOf[${i}]`, depth + 1));
  }
}

/** The work left, and the keys of each object as listed once: a listing is made once and charged each time it is walked. */
type Budget = { steps: number; keys: WeakMap<object, string[]> };

/** The own keys of `value`, charging one step per key walked. */
function keysOf(value: object, budget: Budget): string[] {
  let keys = budget.keys.get(value);
  if (!keys) {
    keys = Object.keys(value);
    budget.keys.set(value, keys);
  }
  budget.steps -= keys.length;
  return keys;
}

/** Deep equality of two JSON values; every node compared costs a step. */
function equal(a: unknown, b: unknown, budget: Budget): boolean {
  if (--budget.steps < 0) return false;
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((inner, i) => equal(inner, (b as unknown[])[i], budget));
  const ka = keysOf(a, budget);
  const kb = keysOf(b, budget);
  if (budget.steps < 0) return false;
  return ka.length === kb.length && ka.every((key) => Object.hasOwn(b, key) && equal((a as never)[key], (b as never)[key], budget));
}

const typeOf = (value: unknown): TypeName | 'other' =>
  value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : typeof value === 'number'
        ? Number.isInteger(value)
          ? 'integer'
          : 'number'
        : typeof value === 'string' || typeof value === 'boolean' || typeof value === 'object'
          ? (typeof value as TypeName)
          : 'other';

/**
 * Where `value` holds something JSON cannot carry back as it is (a number that
 * is not finite, as `JSON.parse` gives for 1e309), if anywhere: what is stored
 * must be what was checked.
 */
function notJson(value: unknown, path: string, budget: Budget): { path: string; why: string } | undefined {
  if (--budget.steps < 0) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : { path, why: `${String(value)} is not a finite number` };
  if (typeof value !== 'object' || value === null) return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = notJson(value[i], `${path}[${i}]`, budget);
      if (found) return found;
    }
    return undefined;
  }
  for (const key of keysOf(value, budget)) {
    const found = notJson((value as Record<string, unknown>)[key], pathOf(path, key), budget);
    if (found) return found;
  }
  return undefined;
}

/**
 * What in `value` does not fit `schema` (one `checkSchema` gave), as
 * "<path>: <why>" lines; empty when it fits. At most 10 problems, each of at
 * most 300 characters; no value is repeated past a short cut.
 */
export function validate(value: unknown, schema: JsonSchema): string[] {
  const budget: Budget = { steps: MAX_STEPS, keys: new WeakMap() };
  const tooLarge = ['$: the value is too large to check against this schema'];
  // The walk for depth is work too: within the same bound.
  const deep = depthOf(value, MAX_VALUE_DEPTH, budget) > MAX_VALUE_DEPTH;
  if (budget.steps < 0) return tooLarge;
  if (deep) return [`$: the value nests more than ${MAX_VALUE_DEPTH} deep`];
  const broken = notJson(value, '$', budget);
  if (budget.steps < 0) return tooLarge;
  // The path is cut in the middle, never the reason.
  if (broken) return [`${shortPath(broken.path, broken.why)}: ${broken.why}`];
  const problems: string[] = [];
  check(value, schema, '$', problems, budget);
  if (budget.steps < 0) return tooLarge;
  return problems.slice(0, MAX_PROBLEMS).map(cut);
}

const cut = (problem: string) => {
  const chars = Array.from(problem);
  return chars.length > MAX_PROBLEM_LENGTH ? `${chars.slice(0, MAX_PROBLEM_LENGTH - 1).join('')}…` : problem;
};

function check(value: unknown, s: JsonSchema, path: string, problems: string[], budget: Budget): void {
  if (--budget.steps < 0) return;
  const add = (why: string) => {
    if (problems.length < MAX_PROBLEMS) problems.push(`${path}: ${why}`);
  };
  if (Object.hasOwn(s, 'type')) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as TypeName[];
    const actual = typeOf(value);
    const fits = types.some((type) => type === actual || (type === 'number' && actual === 'integer'));
    if (!fits) {
      add(`expected ${types.join(' or ')}, got ${actual}`);
      return;
    }
  }
  if (Object.hasOwn(s, 'const') && !equal(value, s.const, budget)) add(`must be ${shown(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((option) => budget.steps-- >= 0 && equal(value, option, budget))) {
    add(`must be one of ${shown(s.enum)}`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) add(`must be at least ${s.minimum}`);
    if (typeof s.maximum === 'number' && value > s.maximum) add(`must be at most ${s.maximum}`);
  }
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    budget.steps -= Math.floor(length / 64);
    if (typeof s.minLength === 'number' && length < s.minLength) add(`must have at least ${s.minLength} characters`);
    if (typeof s.maxLength === 'number' && length > s.maxLength) add(`must have at most ${s.maxLength} characters`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) add(`must have at least ${s.minItems} items`);
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) add(`must have at most ${s.maxItems} items`);
    if (isObject(s.items)) {
      for (let i = 0; i < value.length && problems.length < MAX_PROBLEMS && budget.steps >= 0; i++) check(value[i], s.items, `${path}[${i}]`, problems, budget);
    }
  }
  if (isObject(value)) {
    const properties = isObject(s.properties) ? (s.properties as Record<string, JsonSchema>) : {};
    if (Array.isArray(s.required)) {
      for (const key of s.required as string[]) {
        if (--budget.steps < 0) return;
        if (!Object.hasOwn(value, key)) add(`missing required property ${shown(key)}`);
      }
    }
    for (const key of keysOf(value, budget)) {
      if (problems.length >= MAX_PROBLEMS || budget.steps < 0) break;
      const inner = value[key];
      if (Object.hasOwn(properties, key)) check(inner, properties[key]!, pathOf(path, key), problems, budget);
      else if (s.additionalProperties === false) add(`property ${shown(key)} is not allowed`);
    }
  }
  if (Array.isArray(s.anyOf)) {
    const branches = s.anyOf as JsonSchema[];
    const fits = branches.some((branch) => {
      const inner: string[] = [];
      check(value, branch, path, inner, budget);
      return inner.length === 0 && budget.steps >= 0;
    });
    if (!fits) add(`matches none of the ${branches.length} schemas in anyOf`);
  }
}
