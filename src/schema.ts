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
/** The most (schema, value) pairs one check visits: a bound on the work, whatever `anyOf` asks. */
const MAX_STEPS = 200_000;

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

const pathOf = (path: string, key: string) => (/^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`);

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
function depthOf(value: unknown, limit: number, depth = 0): number {
  if (depth > limit || typeof value !== 'object' || value === null) return depth;
  let deepest = depth;
  for (const inner of Array.isArray(value) ? value : Object.values(value)) {
    deepest = Math.max(deepest, depthOf(inner, limit, depth + 1));
    if (deepest > limit) return deepest;
  }
  return deepest;
}

/**
 * Throws, saying where and why, unless `schema` is one this checker takes in
 * full: an object made only of the supported keywords (and annotations), at
 * most 256 KiB as JSON and 32 schemas deep.
 */
export function checkSchema(schema: unknown): asserts schema is JsonSchema {
  const bytes = jsonBytes(schema);
  if (bytes === undefined) throw new Error('outputSchema must be JSON');
  if (bytes > MAX_SCHEMA_BYTES) throw new Error(`outputSchema takes ${bytes} bytes; the most is ${MAX_SCHEMA_BYTES}`);
  walk(schema, '$', 0);
}

function walk(schema: unknown, path: string, depth: number): void {
  const fail = (why: string): never => {
    throw new Error(`outputSchema at ${path}: ${why}`);
  };
  if (depth > MAX_SCHEMA_DEPTH) fail(`schemas nest more than ${MAX_SCHEMA_DEPTH} deep`);
  if (!isObject(schema)) fail('a schema must be an object');
  const s = schema as Record<string, unknown>;
  for (const key of Object.keys(s)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) fail(`the keyword "${key}" is not supported`);
  }
  if ('type' in s) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (types.length === 0 || !types.every((type) => TYPES.includes(type as TypeName))) {
      fail(`type must be one of ${TYPES.join(', ')}, or a list of them`);
    }
  }
  if ('properties' in s) {
    if (!isObject(s.properties)) fail('properties must be an object');
    for (const [key, inner] of Object.entries(s.properties as object)) walk(inner, `${path}.properties${pathOf('', key)}`, depth + 1);
  }
  if ('required' in s && (!Array.isArray(s.required) || !s.required.every((key) => typeof key === 'string'))) {
    fail('required must be a list of property names');
  }
  if ('additionalProperties' in s && typeof s.additionalProperties !== 'boolean') {
    fail('additionalProperties must be true or false');
  }
  if ('items' in s) walk(s.items, `${path}.items`, depth + 1);
  if ('enum' in s && (!Array.isArray(s.enum) || s.enum.length === 0)) fail('enum must be a list with at least one value');
  for (const key of ['minimum', 'maximum'] as const) {
    if (key in s && (typeof s[key] !== 'number' || !Number.isFinite(s[key]))) fail(`${key} must be a number`);
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (key in s && (!Number.isInteger(s[key]) || (s[key] as number) < 0)) fail(`${key} must be a whole number, 0 or more`);
  }
  if ('anyOf' in s) {
    if (!Array.isArray(s.anyOf) || s.anyOf.length === 0) fail('anyOf must be a list with at least one schema');
    (s.anyOf as unknown[]).forEach((inner, i) => walk(inner, `${path}.anyOf[${i}]`, depth + 1));
  }
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((inner, i) => equal(inner, (b as unknown[])[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((key) => Object.hasOwn(b, key) && equal((a as never)[key], (b as never)[key]));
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
 * What in `value` does not fit `schema` (one already passed by `checkSchema`),
 * as "<path>: <why>" lines; empty when it fits. At most 10 problems.
 */
export function validate(value: unknown, schema: JsonSchema): string[] {
  if (depthOf(value, MAX_VALUE_DEPTH) > MAX_VALUE_DEPTH) return [`$: the value nests more than ${MAX_VALUE_DEPTH} deep`];
  const problems: string[] = [];
  const budget = { steps: MAX_STEPS };
  check(value, schema, '$', problems, budget);
  if (budget.steps < 0) return ['$: the value is too large to check against this schema'];
  return problems.slice(0, MAX_PROBLEMS);
}

function check(value: unknown, s: JsonSchema, path: string, problems: string[], budget: { steps: number }): void {
  if (--budget.steps < 0) return;
  const add = (why: string) => {
    if (problems.length < MAX_PROBLEMS) problems.push(`${path}: ${why}`);
  };
  if ('type' in s) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as TypeName[];
    const actual = typeOf(value);
    const fits = types.some((type) => type === actual || (type === 'number' && actual === 'integer'));
    if (!fits) {
      add(`expected ${types.join(' or ')}, got ${actual}`);
      return;
    }
  }
  if ('const' in s && !equal(value, s.const)) add(`must be ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((option) => equal(value, option))) {
    add(`must be one of ${JSON.stringify(s.enum).slice(0, 200)}`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) add(`must be at least ${s.minimum}`);
    if (typeof s.maximum === 'number' && value > s.maximum) add(`must be at most ${s.maximum}`);
  }
  if (typeof value === 'string') {
    const length = Array.from(value).length;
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
      for (const key of s.required as string[]) if (!Object.hasOwn(value, key)) add(`missing required property "${key}"`);
    }
    for (const [key, inner] of Object.entries(value)) {
      if (problems.length >= MAX_PROBLEMS || budget.steps < 0) break;
      if (Object.hasOwn(properties, key)) check(inner, properties[key]!, pathOf(path, key), problems, budget);
      else if (s.additionalProperties === false) add(`property "${key}" is not allowed`);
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
