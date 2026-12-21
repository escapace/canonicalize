/* oxlint-disable typescript/no-unsafe-assignment */
/* oxlint-disable typescript/no-explicit-any */

interface SerializationState {
  readonly stack: Set<object>
}

// Input hooks can replace built-ins mid-traversal. Capture the serializer's own operations
// at module initialization, while keeping property lookup on the input dynamic.
const { isArray } = Array
const { isFinite: isFiniteNumber, MAX_SAFE_INTEGER: maxSafeInteger } = Number
const { min, trunc } = Math
const { keys: objectKeys } = Object
const { apply: applyFunction, get: getProperty } = Reflect
const box = Object
const toString = String
const stringify = JSON.stringify
const NativeError = Error
const NativeMap = Map
const NativeProxy = Proxy
const NativeSet = Set
const NativeTypeError = TypeError

// These methods need different receivers on each call, so binding to one instance would
// not work. Bind Function#call to each method and require the receiver as the first argument.
/* oxlint-disable typescript/unbound-method */
const sortKeys: (keys: string[]) => void = Function.prototype.call.bind(Array.prototype.sort)
const getSerialized: (map: Map<string, string | undefined>, key: string) => string | undefined =
  Function.prototype.call.bind(Map.prototype.get)
const setSerialized: (
  map: Map<string, string | undefined>,
  key: string,
  value: string | undefined,
) => void = Function.prototype.call.bind(Map.prototype.set)
const addAncestor: (stack: Set<object>, value: object) => void = Function.prototype.call.bind(
  Set.prototype.add,
)
const deleteAncestor: (stack: Set<object>, value: object) => void = Function.prototype.call.bind(
  Set.prototype.delete,
)
const hasAncestor: (stack: Set<object>, value: object) => boolean = Function.prototype.call.bind(
  Set.prototype.has,
)
/* oxlint-enable typescript/unbound-method */

const arrayLengthProbeStop = new NativeError(
  'Reached the first index of the JSON array length probe',
)

function isObjectLike(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function isCallable(value: unknown): value is (...arguments_: any[]) => unknown {
  return typeof value === 'function'
}

function serializeWithoutObjectProperties(value: bigint | object): string | undefined {
  // Pass the already-resolved value to native JSON for boxed primitives and raw JSON.
  // The empty property list keeps native JSON from reading ordinary object members.
  return stringify({ toJSON: () => value }, [])
}

function checkNativeArrayLength(length: number): void {
  // Ask the engine whether it rejects the length before reading an element. Stop at
  // the first element on engines that accept the length, without building a second array.
  const probe = new NativeProxy([], {
    get(_target, key) {
      if (key === 'toJSON') return undefined
      if (key === 'length') return length
      throw arrayLengthProbeStop
    },
  })

  try {
    stringify(probe)
  } catch (error) {
    if (error === arrayLengthProbeStop) return
    throw error
  }

  throw new NativeError('Array length probe did not reach the first element')
}

function serializeArray(state: SerializationState, value: any[]): string {
  if (hasAncestor(state.stack, value)) {
    throw new NativeTypeError('Converting circular structure to JSON')
  }

  addAncestor(state.stack, value)

  try {
    const truncatedLength = trunc(value.length)
    const length = truncatedLength > 0 ? min(truncatedLength, maxSafeInteger) : 0
    // Above this threshold even the smallest possible output exceeds 33 million code units.
    if (length >= 2 ** 24) checkNativeArrayLength(length)

    let output = '['

    for (let index = 0; index < length; index += 1) {
      if (index > 0) {
        output += ','
      }

      const element = value[index]

      if (element === null) {
        output += 'null'
        continue
      }

      if (element === true) {
        output += 'true'
        continue
      }

      if (element === false) {
        output += 'false'
        continue
      }

      if (typeof element === 'string') {
        output += stringify(element)
        continue
      }

      if (typeof element === 'number') {
        output += isFiniteNumber(element) ? toString(element) : 'null'
        continue
      }

      if (element === undefined || typeof element === 'symbol') {
        output += 'null'
        continue
      }

      output += serializeValue(state, toString(index), element) ?? 'null'
    }

    output += ']'
    return output
  } finally {
    deleteAncestor(state.stack, value)
  }
}

function serializeObject(state: SerializationState, value: Record<string, any>): string {
  if (hasAncestor(state.stack, value)) {
    throw new NativeTypeError('Converting circular structure to JSON')
  }

  addAncestor(state.stack, value)

  try {
    // Evaluate properties in JSON/Object.keys traversal order first, then emit in canonical order.
    // This preserves getter/toJSON side effects from visitation order while keeping deterministic output.
    const traversalKeys = objectKeys(value)
    const keyCount = traversalKeys.length

    if (keyCount === 0) {
      return '{}'
    }

    if (keyCount === 1) {
      const onlyKey = traversalKeys[0]
      const serialized = serializeValue(state, onlyKey, value[onlyKey])
      if (serialized === undefined) {
        return '{}'
      }

      return '{' + stringify(onlyKey) + ':' + serialized + '}'
    }

    const serializedByKey = new NativeMap<string, string | undefined>()

    for (let index = 0; index < keyCount; index += 1) {
      const key = traversalKeys[index]
      setSerialized(serializedByKey, key, serializeValue(state, key, value[key]))
    }

    sortKeys(traversalKeys)
    let output = '{'
    let isFirst = true

    for (let index = 0; index < keyCount; index += 1) {
      const key = traversalKeys[index]
      const serialized = getSerialized(serializedByKey, key)
      if (serialized !== undefined) {
        if (!isFirst) {
          output += ','
        }

        output += stringify(key)
        output += ':'
        output += serialized
        isFirst = false
      }
    }

    output += '}'
    return output
  } finally {
    deleteAncestor(state.stack, value)
  }
}

function getValueProperty(value: bigint | object, property: string): unknown {
  // Look up properties on a boxed bigint, but pass the primitive to accessors.
  return getProperty(box(value), property, value)
}

function serializeValue(
  state: SerializationState,
  key: string,
  inputValue: unknown,
): string | undefined {
  let value = inputValue

  if (value === null) {
    return 'null'
  }

  if (value === true) {
    return 'true'
  }

  if (value === false) {
    return 'false'
  }

  if (typeof value === 'string') {
    return stringify(value)
  }

  if (typeof value === 'number') {
    return isFiniteNumber(value) ? toString(value) : 'null'
  }

  if (value === undefined || typeof value === 'symbol') {
    return undefined
  }

  // Functions participate in toJSON lookup but aren't emitted as JSON objects.
  const toJSON = getValueProperty(value, 'toJSON')
  if (isCallable(toJSON)) {
    value = applyFunction(toJSON, value, [key])
  }

  if (value === null) {
    return 'null'
  }

  if (value === true) {
    return 'true'
  }

  if (value === false) {
    return 'false'
  }

  if (typeof value === 'string') {
    return stringify(value)
  }

  if (typeof value === 'number') {
    return isFiniteNumber(value) ? toString(value) : 'null'
  }

  if (typeof value === 'bigint') {
    return serializeWithoutObjectProperties(value)
  }

  if (isObjectLike(value)) {
    if (isArray(value)) {
      return serializeArray(state, value)
    }

    const serialized = serializeWithoutObjectProperties(value)
    return serialized === '{}' ? serializeObject(state, value as Record<string, any>) : serialized
  }

  return undefined
}

/**
 * Converts a value to a canonical JSON string with object keys in lexicographic order.
 *
 * @remarks
 * Value semantics follow `JSON.stringify` for the supported domain, including `toJSON` lookup
 * and invocation, boxed-primitive coercion, sparse-array traversal, `Date` conversion via
 * `Date.prototype.toJSON`, and circular-structure detection.
 *
 * Unlike `JSON.stringify`, this function throws when serialization produces no top-level
 * JSON text. Within containers, values with no JSON representation are still omitted as
 * object properties or serialized as `null` in arrays.
 *
 * Object keys are emitted in lexicographic string code-unit order, equivalent to
 * `Object.keys(obj).sort()`. Integer-like keys follow the same order rather than the
 * numeric-first ordering that `JSON.stringify` applies. Replacer and spacing parameters
 * are not supported.
 *
 * @param value - Value to serialize.
 * @returns Canonical JSON text.
 * @throws {@link TypeError} If serialization produces no top-level JSON text, encounters
 * a circular reference, or encounters a `bigint` that remains after `toJSON` handling.
 */
export function canonicalize(value: unknown): string {
  const state: SerializationState = { stack: new NativeSet() }

  const output = serializeValue(state, '', value)
  if (output === undefined) {
    throw new NativeTypeError('Value is not JSON serializable')
  }

  return output
}
