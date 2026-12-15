import { expect, test } from 'vitest';
import { checkSchema, validate, type JsonSchema } from '../src/schema.ts';

const fits = (schema: JsonSchema, value: unknown) => {
  checkSchema(schema);
  return validate(value, schema);
};

test('each supported keyword checks what it says, with the path of what does not fit', () => {
  expect(fits({ type: 'integer' }, 1.5)).toEqual(['$: expected integer, got number']);
  expect(fits({ type: 'number' }, 2)).toEqual([]);
  expect(fits({ type: ['string', 'null'] }, null)).toEqual([]);
  expect(fits({ type: 'boolean' }, 'true')).toEqual(['$: expected boolean, got string']);
  expect(fits({ type: 'object' }, [])).toEqual(['$: expected object, got array']);
  expect(fits({ enum: ['a', { b: [1] }] }, { b: [1] })).toEqual([]);
  expect(fits({ enum: ['a'] }, 'b')).toEqual(['$: must be one of ["a"]']);
  expect(fits({ const: { x: 1 } }, { x: 1 })).toEqual([]);
  expect(fits({ const: { x: 1 } }, { x: 1, y: 2 })).toEqual(['$: must be {"x":1}']);
  expect(fits({ minimum: 1, maximum: 3 }, 4)).toEqual(['$: must be at most 3']);
  expect(fits({ minimum: 1 }, 0)).toEqual(['$: must be at least 1']);
  // Characters, not UTF-16 units.
  expect(fits({ minLength: 2, maxLength: 2 }, '😀😀')).toEqual([]);
  expect(fits({ maxLength: 1 }, 'ab')).toEqual(['$: must have at most 1 characters']);
  expect(fits({ minItems: 1 }, [])).toEqual(['$: must have at least 1 items']);
  expect(fits({ maxItems: 1 }, [1, 2])).toEqual(['$: must have at most 1 items']);
  expect(fits({ items: { type: 'string' } }, ['a', 2])).toEqual(['$[1]: expected string, got integer']);
  const person: JsonSchema = {
    type: 'object',
    properties: { name: { type: 'string' }, 'odd key': { type: 'number' }, tags: { type: 'array', items: { enum: ['x'] } } },
    required: ['name'],
    additionalProperties: false,
  };
  expect(fits(person, { 'odd key': 'n', tags: ['y'], more: 1 })).toEqual([
    '$: missing required property "name"',
    '$["odd key"]: expected number, got string',
    '$.tags[0]: must be one of ["x"]',
    '$: property "more" is not allowed',
  ]);
  expect(fits({ anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] }, 3)).toEqual([]);
  expect(fits({ anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] }, -3)).toEqual([
    '$: matches none of the 2 schemas in anyOf',
  ]);
  // Annotations are taken and change nothing.
  expect(fits({ title: 't', description: 'd', $schema: 'x', default: 1, examples: [1], $comment: 'c' }, 'anything')).toEqual([]);
});

test('a schema that uses something else is refused, saying where', () => {
  for (const [schema, why] of [
    [{ $ref: '#' }, /at \$: the keyword "\$ref" is not supported/],
    [{ properties: { a: { items: { oneOf: [] } } } }, /at \$\.properties\.a\.items: the keyword "oneOf"/],
    [{ anyOf: [{ type: 'string' }, { not: {} }] }, /at \$\.anyOf\[1\]: the keyword "not"/],
    [{ type: 'string', pattern: '^a' }, /"pattern"/],
    [{ type: 'string', format: 'uri' }, /"format"/],
    [{ type: 'object', patternProperties: {} }, /"patternProperties"/],
    [{ type: [] }, /type must be one of/],
    [{ required: 'name' }, /required must be a list/],
    [{ enum: [] }, /enum must be a list with at least one value/],
    [{ anyOf: [] }, /anyOf must be a list with at least one schema/],
    [{ minimum: 'one' }, /minimum must be a number/],
    [{ minLength: -1 }, /minLength must be a whole number/],
    [{ maxItems: 1.5 }, /maxItems must be a whole number/],
    [{ items: true }, /at \$\.items: a schema must be an object/],
    [null, /a schema must be an object/],
  ] as Array<[unknown, RegExp]>) {
    expect(() => checkSchema(schema)).toThrow(why);
  }
});

test('the walk is bounded: schema size and depth, value depth, and the work anyOf asks', () => {
  expect(() => checkSchema({ description: 'x'.repeat(256 * 1024) })).toThrow(/the most is 262144/);
  let deep: JsonSchema = {};
  for (let i = 0; i < 33; i++) deep = { anyOf: [deep] };
  expect(() => checkSchema(deep)).toThrow(/nest more than 32 deep/);
  // A value deeper than allowed is refused before it is walked.
  let value: unknown = 1;
  for (let i = 0; i < 100; i++) value = [value];
  expect(validate(value, {})).toEqual(['$: the value nests more than 64 deep']);
  // Many branches against many items (each fits only the last): refused as too large instead of checked at length.
  const branches = Array.from({ length: 2000 }, (_, i) => ({ const: i }));
  const items = Array.from({ length: 2000 }, () => 1999);
  expect(validate(items, { items: { anyOf: branches } })).toEqual(['$: the value is too large to check against this schema']);
  // At most ten problems.
  expect(validate(Array(50).fill('x'), { items: { type: 'number' } })).toHaveLength(10);
});
