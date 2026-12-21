import { describe, expect, it } from 'vitest'

import { canonicalize } from './index.ts'

function expectThrowParity(factory: () => unknown): void {
  let jsonError: unknown
  let canonicalError: unknown

  try {
    JSON.stringify(factory())
  } catch (error) {
    jsonError = error
  }

  try {
    canonicalize(factory())
  } catch (error) {
    canonicalError = error
  }

  expect(jsonError).toBeInstanceOf(TypeError)
  expect(canonicalError).toBeInstanceOf(TypeError)
  expect(canonicalError).toMatchObject({ message: 'Converting circular structure to JSON' })
}

function expectNoThrowParity(factory: () => unknown): void {
  expect(() => JSON.stringify(factory())).not.toThrow()
  expect(() => canonicalize(factory())).not.toThrow()
}

describe('deep-container-traversal', () => {
  it('serializes-a-deep-mixed-value-returned-by-tojson', () => {
    const depth = 6000
    let value: unknown = 1
    for (let index = 0; index < depth; index += 1) {
      value = { x: [value] }
    }

    expect(canonicalize({ toJSON: () => value })).toBe(
      '{"x":['.repeat(depth) + '1' + ']}'.repeat(depth),
    )
  })

  it('can-revisit-a-shared-value-after-unwinding-a-deep-branch', () => {
    const shared = { value: 1 }
    const depth = 16
    let branch: unknown = shared
    for (let index = 0; index < depth; index += 1) {
      branch = [branch]
    }

    expect(canonicalize([branch, shared])).toBe(
      '['.repeat(depth + 1) + '{"value":1}' + ']'.repeat(depth) + ',{"value":1}]',
    )
  })

  it('reports-an-active-ancestor-in-a-deep-value-as-a-cycle', () => {
    const ancestor: unknown[] = []
    let child: unknown = ancestor
    for (let index = 0; index < 6000; index += 1) {
      child = { x: [child] }
    }
    ancestor.push(child)

    expect(() => canonicalize(ancestor)).toThrow(TypeError)
  })
})

describe('circular-structure-behavior-parity', () => {
  it('throws-for-direct-object-self-reference', () => {
    expectThrowParity(() => {
      const value: { self?: unknown } = {}
      value.self = value
      return value
    })
  })

  it('throws-for-indirect-object-cycles', () => {
    expectThrowParity(() => {
      const left: { right?: unknown } = {}
      const right: { left?: unknown } = {}
      left.right = right
      right.left = left
      return left
    })
  })

  it('throws-for-direct-array-self-reference', () => {
    expectThrowParity(() => {
      const value: unknown[] = []
      value.push(value)
      return value
    })
  })

  it('throws-for-object-array-object-cycles', () => {
    expectThrowParity(() => {
      const root: { list: unknown[] } = { list: [] }
      root.list.push(root)
      return root
    })
  })

  it('throws-for-array-object-array-cycles', () => {
    expectThrowParity(() => {
      const root: unknown[] = []
      const child: { root?: unknown } = {}
      child.root = root
      root.push(child)
      return root
    })
  })

  it('throws-for-deep-nested-cycles', () => {
    expectThrowParity(() => {
      const root: { a?: unknown } = {}
      const a: { b?: unknown } = {}
      const b: { c?: unknown } = {}
      const c: { root?: unknown } = {}
      root.a = a
      a.b = b
      b.c = c
      c.root = root
      return root
    })
  })

  it('does-not-throw-for-repeated-non-cyclic-references', () => {
    expectNoThrowParity(() => {
      const shared = { value: 1 }
      return { a: shared, b: shared }
    })
  })

  it('visits-a-shared-hook-and-its-result-once-per-branch-in-traversal-order', () => {
    const keys: string[] = []
    const result = { ok: true }
    const shared = {
      toJSON(key: string) {
        keys.push(key)
        return result
      },
    }
    const input: Record<string, unknown> = {}
    input.z = [shared]
    input.a = shared

    expect(canonicalize(input)).toEqual('{"a":{"ok":true},"z":[{"ok":true}]}')
    expect(keys).toEqual(['0', 'a'])
  })

  it('throws-when-tojson-returns-an-active-ancestor', () => {
    const ancestor: { child?: unknown } = {}
    ancestor.child = { toJSON: () => ancestor }

    expect(() => canonicalize(ancestor)).toThrow(TypeError)
    expect(() => JSON.stringify(ancestor)).toThrow(TypeError)
  })

  it('does-not-throw-when-tojson-breaks-a-potential-cycle', () => {
    expectNoThrowParity(() => {
      const value: { self?: unknown; toJSON: () => { ok: boolean } } = {
        toJSON() {
          return { ok: true }
        },
      }
      value.self = value
      return value
    })
  })
})
