export type ObjectSlot<Text> = string | symbol | SerializedMember<Text>

interface SerializedMember<Text> {
  readonly key: string
  readonly value: Text | undefined
}

interface Ancestor {
  readonly parent: Ancestor | undefined
  readonly value: object
}

export const stringify: typeof JSON.stringify = JSON.stringify
const NativeError = Error
const NativeSet = Set
const NativeTypeError = TypeError

// Bind Function#call so operations on different private receivers never look up a method
// after a caller's hook can have replaced it.
/* oxlint-disable typescript/unbound-method */
const sortSlots: <Text>(
  slots: Array<ObjectSlot<Text>>,
  compare: (left: ObjectSlot<Text>, right: ObjectSlot<Text>) => number,
) => void = Function.prototype.call.bind(Array.prototype.sort)
export const matchString: (pattern: RegExp, input: string) => RegExpExecArray | null =
  Function.prototype.call.bind(RegExp.prototype.exec)
export const addAncestor: (stack: Set<object>, value: object) => void =
  Function.prototype.call.bind(Set.prototype.add)
export const deleteAncestor: (stack: Set<object>, value: object) => void =
  Function.prototype.call.bind(Set.prototype.delete)
const hasAncestor: (stack: Set<object>, value: object) => boolean = Function.prototype.call.bind(
  Set.prototype.has,
)
/* oxlint-enable typescript/unbound-method */

// Only printable ASCII other than quotes and backslashes can take the fast path.
const needsNativeStringEncoding = /[^\x20\x21\x23-\x5B\x5D-\x7E]/
const maxInsertionSortKeys = 12
const ancestorSetDepth = 8

export function canQuoteDirectly(value: string): boolean {
  // A short scan avoids a native RegExp call; the RegExp is faster for longer strings.
  if (value.length > 16) return matchString(needsNativeStringEncoding, value) === null
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character < ' ' || character > '~' || character === '"' || character === '\\') return false
  }
  return true
}

export function quoteString(value: string): string {
  return canQuoteDirectly(value) ? '"' + value + '"' : stringify(value)
}

export function pendingKey(slot: ObjectSlot<unknown>): string {
  if (typeof slot === 'string') return slot
  throw new NativeError('Expected an unread string key')
}

export function recordMember<Text>(
  slots: Array<ObjectSlot<Text>>,
  index: number,
  value: Text | undefined,
): void {
  const key = pendingKey(slots[index])
  let position = index
  if (slots.length <= maxInsertionSortKeys) {
    // Sort the completed prefix without changing any unread key.
    while (position > 0) {
      const before = serializedMember(slots[position - 1])
      if (before.key <= key) break
      slots[position] = before
      position -= 1
    }
  }
  slots[position] = { key, value }
}

export function sortMembers<Text>(slots: Array<ObjectSlot<Text>>): void {
  if (slots.length > maxInsertionSortKeys) sortSlots(slots, compareMembers)
}

export function memberPrefix(separator: string, key: string): string {
  return separator + quoteString(key) + ':'
}

export function emitObject(slots: Array<ObjectSlot<string>>): string {
  sortMembers(slots)
  let output = '{'
  let separator = ''
  for (let index = 0; index < slots.length; index += 1) {
    const { key, value } = serializedMember(slots[index])
    if (value !== undefined) {
      output += memberPrefix(separator, key) + value
      separator = ','
    }
  }
  return output + '}'
}

// Strict reports cycles with its own error and path. The regular mode throws here.
export function checkAncestors(
  frame: Ancestor | undefined,
  ancestors: Set<object> | undefined,
  value: object,
): Set<object> | undefined
export function checkAncestors(
  frame: Ancestor | undefined,
  ancestors: Set<object> | undefined,
  value: object,
  reportCycle: true,
): false | Set<object> | undefined
export function checkAncestors(
  frame: Ancestor | undefined,
  ancestors: Set<object> | undefined,
  value: object,
  reportCycle?: true,
): false | Set<object> | undefined {
  if (ancestors !== undefined)
    return hasAncestor(ancestors, value) ? circular(reportCycle) : ancestors
  let checked = 0
  for (let cursor = frame; cursor !== undefined; cursor = cursor.parent) {
    if (cursor.value === value) return circular(reportCycle)
    checked += 1
  }
  if (checked < ancestorSetDepth) return undefined
  const active = new NativeSet<object>()
  for (let cursor = frame; cursor !== undefined; cursor = cursor.parent)
    addAncestor(active, cursor.value)
  return active
}

function circular(reportCycle: true | undefined): false {
  if (reportCycle === true) return false
  throw new NativeTypeError('Converting circular structure to JSON')
}

export function serializedMember<Text>(slot: ObjectSlot<Text>): SerializedMember<Text> {
  if (typeof slot === 'object') return slot
  throw new NativeError('Expected a serialized object member')
}

function compareMembers(left: ObjectSlot<unknown>, right: ObjectSlot<unknown>): number {
  const leftKey = serializedMember(left).key
  const rightKey = serializedMember(right).key
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
}
