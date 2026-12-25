# @escapace/canonicalize

Serializes JavaScript values to canonical JSON text. Both serializers sort object keys in UTF-16
code-unit order, like `Object.keys(obj).sort()`.

- Use `canonicalize` when you want `JSON.stringify` conversions, such as turning a `Date` into text.
- Use `canonicalizeStrict` when the text identifies a value. It rejects data that JSON cannot
  represent without converting or omitting it.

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

## `canonicalizeStrict`

```ts
import { canonicalizeStrict } from '@escapace/canonicalize'

canonicalizeStrict({ b: 2, a: [1, null] }, { maxDepth: 2, maxNodes: 7 })
// '{"a":[1,null],"b":2}'

canonicalizeStrict({ a: [1, NaN] })
// CanonicalizeStrictError: code 'not-finite', path ['a', 1]
```

Strict mode accepts JSON primitives and plain arrays and objects. It does not call getters or
`toJSON`. It reads each property through its descriptor and writes the value it checked. Proxy
traps can still run; their exceptions propagate unchanged.

### Options

| Option     | Default    | Effect                                                                                                |
| ---------- | ---------- | ----------------------------------------------------------------------------------------------------- |
| `numbers`  | `'finite'` | Accepts finite numbers. Set `'safe-integer'` to reject fractions and integers outside the safe range. |
| `maxDepth` | `Infinity` | Limits nested arrays and objects, counting the root container as one. `0` permits only primitives.    |
| `maxNodes` | `Infinity` | Counts each value and each object property name, including repeated occurrences.                      |

Both limits accept non-negative safe integers or `Infinity`. Pass an options object with
`Object.prototype` from the current realm or with a `null` prototype. Specify limits as own data
properties. Invalid options throw a plain `TypeError` before the input is read.

Set `maxNodes` when accepting inputs with shared containers or proxies. A proxy can report a
large virtual array even if its target is small. This limit counts nodes, not string lengths,
and does not limit the work a proxy trap can do. An unrepresentable output throws a
`RangeError`, not a `CanonicalizeStrictError`.

### Errors

Data refusals throw `CanonicalizeStrictError`, a subclass of `TypeError`. Its `path` contains
property names, numeric array indices, or a refused symbol key. An empty path means the input
itself. Compare `code` rather than relying on `instanceof` when multiple copies of the package
may be loaded.

| Code               | Reason                                                                           |
| ------------------ | -------------------------------------------------------------------------------- |
| `accessor`         | An enumerable property or element has a getter or setter.                        |
| `array-hole`       | An index below the array length has no own element.                              |
| `array-property`   | An array has a key other than `length` or an index below its length.             |
| `circular`         | A container reappears on the active path.                                        |
| `hidden-property`  | An object has a symbol key, or a required property is missing or non-enumerable. |
| `lone-surrogate`   | A string value or a property name contains an unpaired surrogate.                |
| `max-depth`        | Entering the container would exceed the nesting limit.                           |
| `max-nodes`        | The input or the container's members would exceed the node limit.                |
| `not-finite`       | A number is `NaN` or infinite.                                                   |
| `not-plain`        | A container has an unsupported prototype or array length, or is native raw JSON. |
| `not-safe-integer` | A finite number is not a safe integer under the `'safe-integer'` option.         |
| `unsupported-type` | A value is `undefined`, a function, a symbol, or a `bigint`.                     |

If the input starts as JSON text, detect duplicate names while parsing; `JSON.parse` silently
keeps the last one. Copy plain data from another realm with `structuredClone` in your own realm
before serializing it. Cloning does not make intrinsically unsupported values such as `Date`
into plain JSON data. If you need strict I-JSON, also check for Unicode noncharacters.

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

## function canonicalize [↗](src/canonicalize.ts 'canonicalize')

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
