type ObjectSlot = string | SerializedMember

interface SerializedMember {
  readonly key: string
  readonly value: string | undefined
}

interface Frame {
  index: number
  readonly length: number
  output: string
  readonly parent: Frame | undefined
  readonly slots: ObjectSlot[] | undefined
  readonly value: Record<string, unknown>
}

// Input hooks can replace built-ins mid-traversal. Capture the serializer's own operations
// at module initialization, while keeping property lookup on the input dynamic.
const { isArray } = Array
const { isFinite: isFiniteNumber, MAX_SAFE_INTEGER: maxSafeInteger } = Number
const { min, trunc } = Math
const { keys: objectKeys } = Object
const { apply: applyFunction, get: getProperty } = Reflect
const box: (value: bigint) => object = Object
const stringify = JSON.stringify
const NativeError = Error
const NativeProxy = Proxy
const NativeSet = Set
const NativeTypeError = TypeError

// These methods need different receivers on each call, so binding to one instance would
// not work. Bind Function#call to each method and require the receiver as the first argument.
/* oxlint-disable typescript/unbound-method */
const sortSlots: (
  slots: ObjectSlot[],
  compare: (left: ObjectSlot, right: ObjectSlot) => number,
) => void = Function.prototype.call.bind(Array.prototype.sort)
const matchString: (pattern: RegExp, input: string) => RegExpExecArray | null =
  Function.prototype.call.bind(RegExp.prototype.exec)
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
// Only printable ASCII other than quotes and backslashes can take the fast path.
const needsNativeStringEncoding = /[^\x20\x21\x23-\x5B\x5D-\x7E]/
const maxInsertionSortKeys = 12
const ancestorSetDepth = 8

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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

function serialize(input: unknown): string | undefined {
  // Frames retain only active containers. Resume a parent's reads after its child completes.
  let frame: Frame | undefined
  let ancestors: Set<object> | undefined
  let resolved = resolveValue('', input)

  traversal: while (true) {
    const node = resolved
    let output: string | undefined
    if (typeof node === 'object') {
      const array = isArray(node)
      output = array ? '[]' : serializeWithoutObjectProperties(node)
      if (array || output === '{}') {
        ancestors = checkAncestors(frame, ancestors, node)
        const members = array ? getArrayLength(node) : objectKeys(node)
        const slots = typeof members === 'number' ? undefined : members
        const length = typeof members === 'number' ? members : members.length
        if (length !== 0) {
          frame = { index: 0, length, output: '[', parent: frame, slots, value: node }
          if (ancestors !== undefined) addAncestor(ancestors, node)
          const key = slots === undefined ? 0 : slots[0]
          resolved = resolveValue(key, node[key])
          continue
        }
      }
    } else {
      output = node
    }

    while (frame !== undefined) {
      const { index, length, slots } = frame
      if (slots === undefined) frame.output += output ?? 'null'
      else recordMember(slots, index, output)

      frame.index = index + 1
      if (frame.index < length) {
        if (slots === undefined) frame.output += ','
        const key = slots === undefined ? frame.index : pendingKey(slots[frame.index])
        resolved = resolveValue(key, frame.value[key])
        continue traversal
      }

      output = slots === undefined ? frame.output + ']' : emitObject(slots)
      if (ancestors !== undefined) deleteAncestor(ancestors, frame.value)
      frame = frame.parent
    }
    return output
  }
}

function pendingKey(slot: ObjectSlot): string {
  if (typeof slot === 'string') return slot
  throw new NativeError('Expected an unread object key')
}

function serializedMember(slot: ObjectSlot): SerializedMember {
  if (typeof slot !== 'string') return slot
  throw new NativeError('Expected a serialized object member')
}

function recordMember(slots: ObjectSlot[], index: number, value: string | undefined): void {
  const key = pendingKey(slots[index])
  let position = index
  if (slots.length <= maxInsertionSortKeys) {
    // Insert into the completed prefix. The unread keys stay in their native visitation order.
    while (position > 0) {
      const before = serializedMember(slots[position - 1])
      if (before.key <= key) break
      slots[position] = before
      position -= 1
    }
  }
  slots[position] = { key, value }
}

function compareMembers(left: ObjectSlot, right: ObjectSlot): number {
  const leftKey = serializedMember(left).key
  const rightKey = serializedMember(right).key
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
}

function emitObject(slots: ObjectSlot[]): string {
  // Avoid quadratic work on wide objects by sorting their completed members once.
  if (slots.length > maxInsertionSortKeys) sortSlots(slots, compareMembers)
  let output = '{'
  let separator = ''
  for (let index = 0; index < slots.length; index += 1) {
    const { key, value } = serializedMember(slots[index])
    if (value !== undefined) {
      output += separator + quoteString(key) + ':' + value
      separator = ','
    }
  }
  return output + '}'
}

function quoteString(value: string): string {
  return matchString(needsNativeStringEncoding, value) === null
    ? '"' + value + '"'
    : stringify(value)
}

function checkAncestors(
  frame: Frame | undefined,
  ancestors: Set<object> | undefined,
  value: object,
): Set<object> | undefined {
  if (ancestors !== undefined) {
    if (hasAncestor(ancestors, value))
      throw new NativeTypeError('Converting circular structure to JSON')
    return ancestors
  }
  let checked = 0
  for (let cursor = frame; cursor !== undefined; cursor = cursor.parent) {
    if (cursor.value === value) throw new NativeTypeError('Converting circular structure to JSON')
    checked += 1
  }
  // Check shallow frames directly, then promote once so deeper lookups remain bounded.
  if (checked < ancestorSetDepth) return undefined
  const active = new NativeSet<object>()
  for (let cursor = frame; cursor !== undefined; cursor = cursor.parent)
    addAncestor(active, cursor.value)
  return active
}

function getArrayLength(value: unknown[]): number {
  const truncatedLength = trunc(value.length)
  const length = truncatedLength > 0 ? min(truncatedLength, maxSafeInteger) : 0
  // Above this threshold even the smallest possible output exceeds 33 million code units.
  if (length >= 2 ** 24) checkNativeArrayLength(length)
  return length
}

function resolveValue(
  key: number | string,
  value: unknown,
): string | Record<string, unknown> | undefined {
  if (isObjectLike(value) || typeof value === 'function' || typeof value === 'bigint') {
    // Look up properties on a boxed bigint, but pass the primitive to accessors.
    const target = typeof value === 'bigint' ? box(value) : value
    const toJSON: unknown = getProperty(target, 'toJSON', value)
    if (typeof toJSON === 'function') value = applyFunction(toJSON, value, [`${key}`])
  }

  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return quoteString(value)
  if (typeof value === 'number') return isFiniteNumber(value) ? `${value}` : 'null'
  if (typeof value === 'bigint') return serializeWithoutObjectProperties(value)
  // A function still present after its hook does not have a JSON representation.
  return isObjectLike(value) ? value : undefined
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
  const output = serialize(value)
  if (output === undefined) {
    throw new NativeTypeError('Value is not JSON serializable')
  }

  return output
}
