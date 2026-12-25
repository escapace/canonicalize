import {
  addAncestor,
  canQuoteDirectly,
  checkAncestors,
  deleteAncestor,
  matchString,
  type ObjectSlot,
  pendingKey,
  recordMember,
  serializedMember,
  sortMembers,
  stringify,
} from './canonical-output.ts'
import { checkNativeArrayLength, largeArrayLength } from './native-array-length.ts'

export interface CanonicalizeStrictOptions {
  /** How many containers may be nested, including the outermost. Default: `Infinity`. */
  readonly maxDepth?: number | undefined
  /** Maximum number of values and property names in the output. Default: `Infinity`. */
  readonly maxNodes?: number | undefined
  /** Which numbers are accepted. Default: `'finite'`. */
  readonly numbers?: 'finite' | 'safe-integer' | undefined
}

/** Machine-readable reason a value could not be serialized as strict JSON. */
export type CanonicalizeStrictErrorCode =
  | 'accessor'
  | 'array-hole'
  | 'array-property'
  | 'circular'
  | 'hidden-property'
  | 'lone-surrogate'
  | 'max-depth'
  | 'max-nodes'
  | 'not-finite'
  | 'not-plain'
  | 'not-safe-integer'
  | 'unsupported-type'

const { isArray, prototype: arrayPrototype } = Array
const { isFinite: isFiniteNumber, isSafeInteger } = Number
const { defineProperties, getPrototypeOf, prototype: objectPrototype, setPrototypeOf } = Object
// Reflect performs the same own-descriptor read on the already-checked object.
const { getOwnPropertyDescriptor, ownKeys } = Reflect
const NativeTypeError: TypeErrorConstructor = TypeError
const NativeError = Error
const NativeRangeError = RangeError
const json: typeof JSON & { isRawJSON?: (value: unknown) => boolean } = JSON
const { isRawJSON } = json

// Bind prototype methods to Function#call so private receivers can vary without a live lookup.
/* oxlint-disable typescript/unbound-method */
const hasOwn: (value: object, key: PropertyKey) => boolean =
  /* @__PURE__ */ Function.prototype.call.bind(Object.prototype.hasOwnProperty)
const join: (parts: string[], separator: string) => string =
  /* @__PURE__ */ Function.prototype.call.bind(Array.prototype.join)
const reverse: (path: PropertyKey[]) => void = /* @__PURE__ */ Function.prototype.call.bind(
  Array.prototype.reverse,
)
const nativeIsWellFormed: (() => boolean) | undefined = String.prototype.isWellFormed
/* oxlint-enable typescript/unbound-method */

const loneSurrogate = /\p{Surrogate}/u
// ES2024 runtimes check this natively, several times faster than the RegExp.
const isWellFormed: (value: string) => boolean =
  nativeIsWellFormed === undefined
    ? (value) => matchString(loneSurrogate, value) === null
    : /* @__PURE__ */ Function.prototype.call.bind(nativeIsWellFormed)
const messages: Record<CanonicalizeStrictErrorCode, string> = {
  'accessor': 'Expected a data property',
  'array-hole': 'Expected an own array element',
  'array-property': 'Unexpected array property',
  'circular': 'Converting circular structure to JSON',
  'hidden-property': 'Expected an enumerable string-keyed property',
  'lone-surrogate': 'Expected a string without lone surrogates',
  'max-depth': 'Maximum container depth exceeded',
  'max-nodes': 'Maximum number of JSON nodes exceeded',
  'not-finite': 'Expected a finite number',
  'not-plain': 'Expected a plain object or array',
  'not-safe-integer': 'Expected a safe integer',
  'unsupported-type': 'Expected a JSON value',
}

/** Signals that an input value does not meet the strict JSON contract. */
export class CanonicalizeStrictError extends NativeTypeError {
  /** The stable reason for the refusal. */
  declare readonly code: CanonicalizeStrictErrorCode
  /** Property names and indices leading to the refused place. */
  declare readonly path: readonly PropertyKey[]

  constructor(code: CanonicalizeStrictErrorCode, path: readonly PropertyKey[]) {
    if (typeof code !== 'string' || !hasOwn(messages, code))
      throw new NativeTypeError('Unknown strict error code')
    super(messages[code])
    // Describe own fields explicitly, even if a proxy installed setters or changed built-ins.
    const fields = {
      code: errorField(code, true),
      name: errorField('CanonicalizeStrictError', false),
      path: errorField(path, true),
    }
    defineProperties(this, fields)
  }
}

function errorField(value: unknown, enumerable: boolean): PropertyDescriptor {
  const field = { __proto__: null, configurable: true, enumerable, value, writable: true }
  return field
}

type Frame = ArrayFrame | ObjectFrame
type Text = string | Text[]

type ListedKey = string | symbol

interface FrameBase {
  readonly depth: number
  index: number
  readonly key: PropertyKey | undefined
  readonly parent: Frame | undefined
  readonly value: object
}

interface ArrayFrame extends FrameBase {
  readonly keys: ListedKey[]
  readonly kind: 'array'
  readonly length: number
  output: Text
}

interface ObjectFrame extends FrameBase {
  readonly kind: 'object'
  /** The member prefix, or undefined if native string encoding is deferred. */
  name: string | undefined
  readonly slots: Array<ObjectSlot<Text>>
}

interface Limits {
  maxDepth: number
  remaining: number
  safeIntegers: boolean
}

// Bound the amount of copying even on runtimes that eagerly flatten concatenated strings.
const inlineTextLimit = 8192

/**
 * Serializes plain JSON data to canonical text without invoking getters or `toJSON`.
 *
 * @remarks
 * Proxy traps can run. Serialization uses the property descriptors they report and propagates
 * their exceptions unchanged. Limits only reject values; they do not change accepted output.
 *
 * @param value - The data to serialize.
 * @param options - Optional number policy and limits on depth and node count.
 * @returns Canonical JSON text.
 * @throws {@link CanonicalizeStrictError} If the data violates the strict JSON contract or a limit.
 * @throws {@link TypeError} If the options are invalid.
 * @throws {@link RangeError} If an array is too long for `JSON.parse` to reconstruct or the
 * output exceeds the runtime's string length limit.
 */
export function canonicalizeStrict(value: unknown, options?: CanonicalizeStrictOptions): string {
  const limits = readOptions(options)
  if (limits.remaining === 0) fail('max-nodes', undefined, undefined)
  limits.remaining -= 1
  return flatten(serialize(value, limits))
}

function serialize(input: unknown, limits: Limits): Text {
  let frame: Frame | undefined
  let ancestors: Set<object> | undefined
  let key: PropertyKey | undefined
  let value = input

  traversal: while (true) {
    let text: Text | undefined
    if (typeof value === 'object' && value !== null) {
      const active = checkAncestors(frame, ancestors, value, true)
      if (active === false) fail('circular', frame, key)
      ancestors = active
      if ((frame?.depth ?? 0) >= limits.maxDepth) fail('max-depth', frame, key)

      frame = openContainer(value, frame, key, limits)
      if (ancestors !== undefined) addAncestor(ancestors, value)
    } else {
      text = serializePrimitive(value, limits.safeIntegers, frame, key)
    }

    while (frame !== undefined) {
      if (text !== undefined) {
        if (frame.kind === 'array') appendArrayItem(frame, text)
        else {
          const name = frame.name ?? encodeName(pendingKey(frame.slots[frame.index]))
          recordMember(frame.slots, frame.index, appendText(name, '', text))
          frame.index += 1
        }
      }

      const child: object | undefined =
        frame.kind === 'array'
          ? readArrayRun(frame, limits.safeIntegers)
          : readObjectRun(frame, limits.safeIntegers)
      if (child !== undefined) {
        key = frame.kind === 'array' ? frame.index : pendingKey(frame.slots[frame.index])
        value = child
        continue traversal
      }
      text = finishContainer(frame)
      if (ancestors !== undefined) deleteAncestor(ancestors, frame.value)
      frame = frame.parent
    }
    if (text === undefined) throw new NativeError('Missing strict JSON output')
    return text
  }
}

function readArrayRun(frame: ArrayFrame, safeIntegers: boolean): object | undefined {
  // Scalars need no child frame. Stop on the first container and resume at the same index.
  let { index, output } = frame
  while (index < frame.length) {
    const child = readMember(frame, index)
    if (typeof child === 'object' && child !== null) {
      frame.index = index
      frame.output = output
      return child
    }
    output = appendText(
      output,
      index === 0 ? '' : ',',
      serializePrimitive(child, safeIntegers, frame, index),
    )
    index += 1
  }
  frame.index = index
  frame.output = output
  return undefined
}

function readObjectRun(frame: ObjectFrame, safeIntegers: boolean): object | undefined {
  const { slots } = frame
  while (frame.index < slots.length) {
    const key = slots[frame.index]
    if (typeof key === 'symbol') fail('hidden-property', frame, key)
    if (typeof key !== 'string') throw new NativeError('Expected an unread object key')
    // Check the name before reading the descriptor, but defer any encoding that can
    // exceed the runtime's string length limit until the member has been accepted.
    const name = checkedName(key, frame)
    const child = readMember(frame, key)
    if (typeof child === 'object' && child !== null) {
      frame.name = name
      return child
    }
    const text = serializePrimitive(child, safeIntegers, frame, key)
    recordMember(slots, frame.index, appendText(name ?? encodeName(key), '', text))
    frame.index += 1
  }
  return undefined
}

function appendArrayItem(frame: ArrayFrame, text: Text): void {
  frame.output = appendText(frame.output, frame.index === 0 ? '' : ',', text)
  frame.index += 1
}

function openContainer(
  value: object,
  parent: Frame | undefined,
  key: PropertyKey | undefined,
  limits: Limits,
): Frame {
  const array = isArray(value)
  const prototype: unknown = getPrototypeOf(value)
  const depth = (parent?.depth ?? 0) + 1
  if (array) {
    if (prototype !== arrayPrototype) fail('not-plain', parent, key)
    const descriptor = getOwnPropertyDescriptor(value, 'length')
    const length: unknown = descriptor?.value
    if (typeof length !== 'number' || !isSafeInteger(length) || length < 0)
      fail('not-plain', parent, key)
    spendNodes(limits, length, parent, key)
    if (length >= largeArrayLength) {
      // JSON.parse must be able to create an ordinary array of this length.
      if (length >= 2 ** 32)
        throw new NativeRangeError('Array length exceeds the JavaScript array limit')
      checkNativeArrayLength(length)
    }
    // Snapshot the keys now; check extras only after the elements have been visited.
    return {
      depth,
      index: 0,
      key,
      keys: ownKeys(value),
      kind: 'array',
      length,
      output: '[',
      parent,
      value,
    }
  }

  // Native raw JSON is always a frozen object with a null prototype.
  if (prototype === null ? isRawJSON?.(value) === true : prototype !== objectPrototype)
    fail('not-plain', parent, key)
  const slots = ownKeys(value)
  spendNodes(limits, slots.length * 2, parent, key)
  return { depth, index: 0, key, kind: 'object', name: undefined, parent, slots, value }
}

function readMember(frame: Frame, key: number | string): unknown {
  const descriptor = getOwnPropertyDescriptor(frame.value, key)
  if (descriptor === undefined)
    fail(frame.kind === 'array' ? 'array-hole' : 'hidden-property', frame, key)
  if (descriptor.enumerable !== true) fail('hidden-property', frame, key)
  if (!hasOwn(descriptor, 'value')) fail('accessor', frame, key)
  return descriptor.value as unknown
}

function finishContainer(frame: Frame): Text {
  if (frame.kind === 'object') {
    const { slots } = frame
    sortMembers(slots)
    let output: Text = '{'
    for (let index = 0; index < slots.length; index += 1) {
      const { value } = serializedMember(slots[index])
      if (value === undefined) throw new NativeError('Missing serialized strict member')
      output = appendText(output, index === 0 ? '' : ',', value)
    }
    return appendText(output, '', '}')
  }

  for (let index = 0; index < frame.keys.length; index += 1) {
    const key = frame.keys[index]
    if (key === 'length' || (index < frame.length && key === `${index}`)) continue
    if (typeof key === 'string') {
      const element = +key
      if (isSafeInteger(element) && element >= 0 && element < frame.length && `${element}` === key)
        continue
    }
    fail('array-property', frame, key)
  }
  return appendText(frame.output, '', ']')
}

function serializePrimitive(
  value: unknown,
  safeIntegers: boolean,
  frame: Frame | undefined,
  key: PropertyKey | undefined,
): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return quote(value, frame, key)
  if (typeof value === 'number') {
    if (!isFiniteNumber(value)) fail('not-finite', frame, key)
    if (safeIntegers && !isSafeInteger(value)) fail('not-safe-integer', frame, key)
    return `${value}`
  }
  return fail('unsupported-type', frame, key)
}

function quote(value: string, frame: Frame | undefined, key: PropertyKey | undefined): string {
  return canQuoteDirectly(value) ? '"' + value + '"' : encodeString(value, frame, key)
}

function checkedName(key: string, frame: Frame): string | undefined {
  if (canQuoteDirectly(key)) return '"' + key + '":'
  if (!isWellFormed(key)) fail('lone-surrogate', frame, key)
  return undefined
}

function encodeName(key: string): string {
  return stringify(key) + ':'
}

function encodeString(
  value: string,
  frame: Frame | undefined,
  key: PropertyKey | undefined,
): string {
  if (!isWellFormed(value)) fail('lone-surrogate', frame, key)
  return stringify(value)
}

function spendNodes(
  limits: Limits,
  count: number,
  frame: Frame | undefined,
  key: PropertyKey | undefined,
): void {
  if (count > limits.remaining) fail('max-nodes', frame, key)
  limits.remaining -= count
}

function fail(
  code: CanonicalizeStrictErrorCode,
  frame: Frame | undefined,
  key: PropertyKey | undefined,
): never {
  const path = privateArray<PropertyKey>([])
  if (key !== undefined) path[path.length] = key
  for (let cursor = frame; cursor !== undefined; cursor = cursor.parent) {
    if (cursor.key !== undefined) path[path.length] = cursor.key
  }
  reverse(path)
  setPrototypeOf(path, arrayPrototype)
  throw new CanonicalizeStrictError(code, path)
}

function readOptions(options: unknown): Limits {
  const limits = { maxDepth: Infinity, remaining: Infinity, safeIntegers: false }
  if (options === undefined) return limits
  if (typeof options !== 'object' || options === null)
    throw new NativeTypeError('Expected a plain strict options object')
  const prototype: unknown = getPrototypeOf(options)
  if (prototype !== objectPrototype && prototype !== null)
    throw new NativeTypeError('Expected a plain strict options object')
  const keys = ownKeys(options)
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]
    if (key !== 'numbers' && key !== 'maxDepth' && key !== 'maxNodes')
      throw new NativeTypeError('Unknown strict option')
    const descriptor = getOwnPropertyDescriptor(options, key)
    if (descriptor === undefined || !hasOwn(descriptor, 'value'))
      throw new NativeTypeError('Expected a strict option to be a data property')
    const value: unknown = descriptor.value
    if (value === undefined) continue
    if (key === 'numbers') {
      if (value !== 'finite' && value !== 'safe-integer')
        throw new NativeTypeError('Invalid numbers option')
      limits.safeIntegers = value === 'safe-integer'
    } else {
      if (
        typeof value !== 'number' ||
        (value !== Infinity && (!isSafeInteger(value) || value < 0))
      ) {
        throw new NativeTypeError(
          'Expected a non-negative safe integer or Infinity for a strict limit',
        )
      }
      if (key === 'maxDepth') limits.maxDepth = value
      else limits.remaining = value
    }
  }
  return limits
}

function appendText(output: Text, prefix: string, text: Text): Text {
  if (
    typeof output === 'string' &&
    typeof text === 'string' &&
    output.length + prefix.length + text.length <= inlineTextLimit
  ) {
    return output + prefix + text
  }
  // A large child stays a fragment; it is not copied again at every ancestor.
  const parts = typeof output === 'string' ? privateArray<Text>([output]) : output
  if (typeof text === 'string') {
    // Keep filling the last fragment, so that small items do not each become one.
    const last = parts.length - 1
    const tail = parts[last]
    if (typeof tail === 'string' && tail.length + prefix.length + text.length <= inlineTextLimit)
      parts[last] = tail + prefix + text
    else parts[parts.length] = prefix + text
  } else {
    if (prefix !== '') parts[parts.length] = prefix
    parts[parts.length] = text
  }
  return parts
}

function flatten(text: Text): string {
  if (typeof text === 'string') return text
  const pending = privateArray<Text>([text])
  const parts = privateArray<string>([])
  while (pending.length > 0) {
    const piece = pending[pending.length - 1]
    pending.length -= 1
    if (typeof piece === 'string') parts[parts.length] = piece
    else {
      for (let index = piece.length - 1; index >= 0; index -= 1)
        pending[pending.length] = piece[index]
    }
  }
  return join(parts, '')
}

function privateArray<Item>(array: Item[]): Item[] {
  // Indexed writes must not invoke a setter installed on Array.prototype by a trap.
  setPrototypeOf(array, null)
  return array
}
