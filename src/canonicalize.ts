import {
  addAncestor,
  checkAncestors,
  deleteAncestor,
  emitObject,
  type ObjectSlot,
  pendingKey,
  quoteString,
  recordMember,
  stringify,
} from './canonical-output.ts'
import { checkNativeArrayLength, largeArrayLength } from './native-array-length.ts'

interface Frame {
  index: number
  readonly length: number
  output: string
  readonly parent: Frame | undefined
  readonly slots: Array<ObjectSlot<string>> | undefined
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
const NativeTypeError = TypeError

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function serializeWithoutObjectProperties(value: bigint | object): string | undefined {
  // Pass the already-resolved value to native JSON for boxed primitives and raw JSON.
  // The empty property list keeps native JSON from reading ordinary object members.
  return stringify({ toJSON: () => value }, [])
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

function getArrayLength(value: unknown[]): number {
  const truncatedLength = trunc(value.length)
  const length = truncatedLength > 0 ? min(truncatedLength, maxSafeInteger) : 0
  if (length >= largeArrayLength) checkNativeArrayLength(length)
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
