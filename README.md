# @escapace/canonicalize

Serializes JavaScript values to canonical JSON text or throws if serialization fails. Object keys are sorted in lexicographic string code-unit order, like `Object.keys(obj).sort()`.

## Install

```bash
pnpm add @escapace/canonicalize
```

## Quick start

```ts
import { canonicalize } from '@escapace/canonicalize'

const value = {
  b: 2,
  a: 1,
  list: [{ y: 2, x: 1 }],
}

const output = canonicalize(value)
// '{"a":1,"b":2,"list":[{"x":1,"y":2}]}'
```

## Behavioral contract

A successful call returns valid JSON text. Traversing nested objects and arrays does not use
the JavaScript call stack. Hooks still run synchronously and can hit the call stack limit in
their own code.

For supported domains, value-handling semantics follow `JSON.stringify`, including:

- primitives and boxed primitives,
- `toJSON(key)` lookup and invocation behavior,
- own enumerable string-keyed properties (symbol keys are ignored),
- sparse arrays and `length`-driven index traversal,
- `Date` conversion through `Date.prototype.toJSON`,
- typed-array object-style serialization,
- circular-structure failure with `TypeError`.

### `toJSON` hooks

Like `JSON.stringify`, `canonicalize` looks up `toJSON` on objects (including functions) and
`bigint` values. If the hook is callable, `canonicalize` uses its return value without calling
`toJSON` again on that result. The hook receives the original value as `this` and the property
name, array index as a string, or an empty string at the top level.

The serializer captures its built-in operations when the module loads. A hook, getter, proxy
trap, or coercion can still change the input or have other side effects, but it cannot replace
those captured operations. This does not protect against changes made before the module loads.

### Values with no JSON representation

If the value has no JSON representation after `toJSON` handling, `canonicalize` throws a
`TypeError` at the top level, omits the value from an object, or writes `null` in an array.
This applies to `undefined`, symbols, and any function still present after hook handling.

```ts
canonicalize(undefined) // throws TypeError
canonicalize({ toJSON: () => undefined }) // throws TypeError
canonicalize({ keep: 1, drop: undefined }) // '{"keep":1}'
canonicalize([1, undefined, 2]) // '[1,null,2]'
```

## Intentional differences from `JSON.stringify`

- No top-level JSON text means `TypeError` instead of an `undefined` return. This follows the
  [WHATWG Infra JSON serialization rule](https://infra.spec.whatwg.org/#serialize-a-javascript-value-to-a-json-string)
  used by `Response.json()`.
- Object keys are emitted in canonical lexicographic order (string code-unit order).
- Replacer and spacing parameters are not part of the API.

Integer-like key ordering differs from `JSON.stringify` / `Object.keys` ordering:

```ts
JSON.stringify({ 2: 'b', 10: 'a' })
// '{"2":"b","10":"a"}'

canonicalize({ 2: 'b', 10: 'a' })
// '{"10":"a","2":"b"}'
```

## Edge cases and failure behavior

### BigInt

```ts
canonicalize(2n)
// throws TypeError
```

If `BigInt.prototype.toJSON` is callable, `canonicalize` uses its return value. A result with no
JSON representation follows the [same rules as any other value](#values-with-no-json-representation).

### Circular structures

```ts
const value: { self?: unknown } = {}
value.self = value

canonicalize(value)
// throws TypeError: Converting circular structure to JSON
```

### Raw JSON runtime support

If the runtime supports `JSON.rawJSON`, `canonicalize` preserves the text of native raw JSON values, including number spellings such as `1.2300`. An ordinary object with a `rawJSON` property is still serialized as an object.

## Migrating from earlier versions

If a missing input is expected, handle it before calling `canonicalize`. For example, replace
`canonicalize(value) ?? fallback` with `value === undefined ? fallback : canonicalize(value)`
if `undefined` is the only case where you expect no output. If a `toJSON` hook intentionally
returns `undefined` at the top level, decide whether to skip serialization before calling instead.
Don't catch every `TypeError` as a missing value: circular references and unsupported `bigint`
values also throw `TypeError`.

Earlier versions ignored `toJSON` hooks on functions. Those hooks now run just as they do with
`JSON.stringify`. If you relied on those functions being ignored, remove or replace them before
serialization.

# API

## function canonicalize [↗](src/index.ts#L265 'canonicalize')

Converts a value to a canonical JSON string with object keys in lexicographic order.

```typescript
export declare function canonicalize(value: unknown): string
```

### Parameters

| Parameter | Type               | Description         |
| --------- | ------------------ | ------------------- |
| `value`   | <pre>unknown</pre> | Value to serialize. |

### Returns

Canonical JSON text.

### Throws

`TypeError` if serialization produces no top-level JSON text, encounters a circular reference,
or encounters a `bigint` that remains after `toJSON` handling.
