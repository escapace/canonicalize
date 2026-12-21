import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

import { canonicalize } from './index.ts'

function arrayProxyReportingLength(length: unknown): unknown[] {
  const child = {
    toJSON(key: string) {
      return key
    },
  }
  return new Proxy([child], {
    get(target, key, receiver: unknown): unknown {
      if (key === 'length') return length
      if (key === '1') throw new Error('unexpected second index visit')
      return Reflect.get(target, key, receiver)
    },
  })
}

describe('json-parity-edge-cases', () => {
  describe('built-ins-replaced-by-user-code', () => {
    it.each([
      { title: 'toJSON', wrap: (read: () => unknown) => ({ x: { toJSON: read } }) },
      {
        title: 'property-getter',
        wrap: (read: () => unknown): object =>
          Object.defineProperty({}, 'x', { enumerable: true, get: read }),
      },
      {
        title: 'proxy-get-trap',
        wrap: (read: () => unknown) =>
          new Proxy(
            { x: null },
            {
              get(target, key, receiver: unknown): unknown {
                return key === 'x' ? read() : Reflect.get(target, key, receiver)
              },
            },
          ),
      },
      {
        title: 'array-length-coercion-hook',
        wrap: (read: () => unknown) => {
          const get = Reflect.get
          const length = {
            [Symbol.toPrimitive]() {
              read()
              return 1
            },
          }
          const array = new Proxy([3], {
            get(target, key, receiver: unknown): unknown {
              return key === 'length' ? length : get(target, key, receiver)
            },
          })
          return { x: { 10: 1, 2: array } }
        },
      },
    ])('keeps-using-native-operations-after-a-$title-replaces-them', ({ wrap }) => {
      const targets = [
        [Array, 'isArray'],
        [Array.prototype, 'sort'],
        [JSON, 'stringify'],
        [Math, 'trunc'],
        [Number, 'isFinite'],
        [Object, 'keys'],
        [Reflect, 'apply'],
        [Reflect, 'get'],
        [RegExp.prototype, 'exec'],
        [Set.prototype, 'add'],
        [Set.prototype, 'delete'],
        [Set.prototype, 'has'],
        [globalThis, 'String'],
      ] as const
      const originals = targets.map(([target, key]) => {
        const descriptor = Object.getOwnPropertyDescriptor(target, key)
        if (descriptor === undefined) throw new Error(`Missing built-in ${key}`)
        return { descriptor, key, target }
      })
      const error = new Error('serializer called a replacement built-in')
      const replacement = () => {
        throw error
      }
      const input: Record<string, unknown> = { 10: 1, 2: [wrap(read), 8] }
      // Force the wide-object sort without changing the expected output.
      for (let index = 0; index < 11; index += 1) input[`omitted-${index}`] = undefined

      function read() {
        for (const { key, target } of originals) {
          Object.defineProperty(target, key, { value: replacement })
        }
        return { 10: 1, 2: [3] }
      }

      let output: string
      try {
        output = canonicalize(input)
      } finally {
        for (const { descriptor, key, target } of originals) {
          Object.defineProperty(target, key, descriptor)
        }
      }
      expect(output).toEqual('{"10":1,"2":[{"x":{"10":1,"2":[3]}},8]}')
    })
  })

  describe('tojson-key-invocation-semantics', () => {
    it('uses-empty-key-at-root-property-name-in-objects-and-string-index-in-arrays', () => {
      const calls: string[] = []
      const value = {
        toJSON(key: string) {
          calls.push(key)
          return key.length === 0 ? { ok: true } : key
        },
      }

      expect(canonicalize(value)).toEqual('{"ok":true}')
      expect(canonicalize({ value })).toEqual('{"value":"value"}')
      expect(canonicalize([value])).toEqual('["0"]')
      expect(calls).toEqual(['', 'value', '0'])
    })

    it('binds-this-to-the-value-being-serialized', () => {
      const value = {
        marker: 123,
        toJSON(this: { marker: number }, key: string) {
          expect(this.marker).toEqual(123)
          return key.length === 0 ? { marker: this.marker } : this.marker
        },
      }

      expect(canonicalize(value)).toEqual('{"marker":123}')
      expect(canonicalize({ value })).toEqual('{"value":123}')
    })

    it('reads-tojson-once-when-it-is-exposed-via-a-getter', () => {
      let gets = 0
      const value = {
        get toJSON() {
          gets += 1
          return () => ({ ok: true })
        },
      }

      expect(canonicalize(value)).toEqual('{"ok":true}')
      expect(gets).toEqual(1)
    })

    it('does-not-fail-when-a-tojson-getter-changes-between-reads', () => {
      let gets = 0
      const value = {
        get toJSON() {
          gets += 1
          if (gets > 1) {
            throw new Error('second get')
          }
          return () => 1
        },
      }

      expect(canonicalize(value)).toEqual('1')
    })

    it('uses-an-inherited-tojson-hook-on-a-function-in-all-contexts', () => {
      const value = Math.max.bind(null)
      const prototype = {}
      Object.setPrototypeOf(prototype, Function.prototype)
      let gets = 0
      Object.defineProperty(prototype, 'toJSON', {
        get() {
          expect(this).toBe(value)
          gets += 1
          return function (this: unknown, key: string) {
            expect(this).toBe(value)
            return key
          }
        },
      })
      Object.setPrototypeOf(value, prototype)

      expect(canonicalize(value)).toEqual('""')
      expect(canonicalize({ value })).toEqual('{"value":"value"}')
      expect(canonicalize([value])).toEqual('["0"]')
      expect(gets).toEqual(3)
    })

    it('calls-a-function-values-own-tojson-hook-even-if-the-hook-shadows-call', () => {
      const toJSON = Object.assign(() => 42, { call: null })
      const value = Object.assign(() => 1, { toJSON })

      expect(canonicalize(value)).toEqual('42')
    })

    it('propagates-an-error-from-a-function-values-tojson-getter-in-an-array', () => {
      const value = Object.defineProperty(() => 1, 'toJSON', {
        get() {
          throw new Error('callable toJSON getter failed')
        },
      })

      expect(() => canonicalize([value])).toThrow('callable toJSON getter failed')
    })

    it('does-not-read-a-parent-constructor-while-visiting-a-child-hook', () => {
      const child = { toJSON: () => 1 }
      const input = Object.defineProperty({ child }, 'constructor', {
        get() {
          child.toJSON = () => 2
          return Object
        },
      })

      const expected = JSON.stringify(input)
      expect(canonicalize(input)).toEqual(expected)
    })

    it('does-not-read-tostringtag-on-a-tojson-result', () => {
      const result = Object.defineProperty({ x: 1 }, Symbol.toStringTag, {
        get() {
          throw new Error('unexpected tag lookup')
        },
      })
      const input = { toJSON: () => result }

      expect(canonicalize(input)).toEqual(JSON.stringify(input))
    })

    it('accepts-cross-realm-tojson-functions', () => {
      const context = vm.createContext({})
      // oxlint-disable-next-line typescript/no-unsafe-assignment
      const value = vm.runInContext('({ toJSON(){ return {a:1} } })', context)

      expect(canonicalize(value)).toEqual('{"a":1}')
    })
  })

  describe('tojson-return-value-matrix', () => {
    it.each([
      { title: 'undefined', toJSON: () => undefined },
      {
        title: 'function-with-a-hook-that-must-not-be-called-again',
        toJSON: () => Object.assign(() => 1, { toJSON: () => 42 }),
      },
      { title: 'symbol', toJSON: () => Symbol('s') },
    ])('handles-$title-return-values-across-root-object-array-contexts', ({ toJSON }) => {
      const value = { toJSON }
      expect(() => canonicalize(value)).toThrow(TypeError)
      expect(canonicalize({ value })).toEqual('{}')
      expect(canonicalize([value])).toEqual('[null]')
    })

    it('serializes-null-return-values-in-all-contexts', () => {
      const value = {
        toJSON() {
          return null
        },
      }
      expect(canonicalize(value)).toEqual('null')
      expect(canonicalize({ value })).toEqual('{"value":null}')
      expect(canonicalize([value])).toEqual('[null]')
    })

    it('serializes-primitive-return-values-in-all-contexts', () => {
      const asNumber = {
        toJSON() {
          return 42
        },
      }
      const asString = {
        toJSON() {
          return 'x'
        },
      }
      const asBoolean = {
        toJSON() {
          return false
        },
      }

      expect(canonicalize(asNumber)).toEqual('42')
      expect(canonicalize({ asNumber })).toEqual('{"asNumber":42}')
      expect(canonicalize([asNumber])).toEqual('[42]')

      expect(canonicalize(asString)).toEqual('"x"')
      expect(canonicalize({ asString })).toEqual('{"asString":"x"}')
      expect(canonicalize([asString])).toEqual('["x"]')

      expect(canonicalize(asBoolean)).toEqual('false')
      expect(canonicalize({ asBoolean })).toEqual('{"asBoolean":false}')
      expect(canonicalize([asBoolean])).toEqual('[false]')
    })

    it('recursively-serializes-object-and-array-return-values', () => {
      const asObject = {
        toJSON() {
          // oxlint-disable-next-line perfectionist/sort-objects
          return { b: 2, a: 1 }
        },
      }
      const asArray = {
        toJSON() {
          // oxlint-disable-next-line perfectionist/sort-objects
          return ['z', { y: 2, x: 1 }]
        },
      }

      expect(canonicalize(asObject)).toEqual('{"a":1,"b":2}')
      expect(canonicalize(asArray)).toEqual('["z",{"x":1,"y":2}]')
    })

    it('throws-when-tojson-returns-bigint', () => {
      const value = {
        toJSON() {
          return 2n
        },
      }
      expect(() => canonicalize(value)).toThrow(TypeError)
    })

    it('propagates-exceptions-thrown-inside-tojson', () => {
      const value = {
        toJSON() {
          throw new Error('boom')
        },
      }

      expect(() => canonicalize(value)).toThrow('boom')
    })

    it('propagates-the-exact-thrown-value-and-does-not-visit-later-siblings', () => {
      const reason = { code: 'hook failed' }
      const visits: string[] = []
      const value = {
        a: [
          {
            toJSON() {
              visits.push('hook')
              // oxlint-disable-next-line typescript/only-throw-error -- Cover arbitrary thrown values.
              throw reason
            },
          },
        ],
        get b() {
          visits.push('later sibling')
          return 1
        },
      }

      let caught: unknown
      try {
        canonicalize(value)
      } catch (error) {
        caught = error
      }

      expect(caught).toBe(reason)
      expect(visits).toEqual(['hook'])
    })
  })

  describe('bigint-corner-cases', () => {
    it('throws-for-bigint-as-root-object-property-and-array-element', () => {
      expect(() => canonicalize(2n)).toThrow(TypeError)
      expect(() => canonicalize({ x: 2n })).toThrow(TypeError)
      expect(() => canonicalize([2n])).toThrow(TypeError)
    })

    it('throws-for-bigint-wrapper-objects', () => {
      expect(() => canonicalize(new Object(2n))).toThrow(TypeError)
    })

    it('uses-the-bigint-primitive-as-the-tojson-getter-and-hook-receiver', () => {
      const bigintPrototype = BigInt.prototype as object
      const originalDescriptor = Object.getOwnPropertyDescriptor(bigintPrototype, 'toJSON')

      Object.defineProperty(bigintPrototype, 'toJSON', {
        configurable: true,
        get(this: bigint) {
          expect(typeof this).toBe('bigint')
          return function (this: bigint) {
            expect(typeof this).toBe('bigint')
            return this === 2n ? this.toString() : undefined
          }
        },
      })

      try {
        expect(canonicalize(2n)).toEqual('"2"')
        expect(canonicalize([2n])).toEqual('["2"]')
        expect(canonicalize({ x: 2n })).toEqual('{"x":"2"}')
        expect(() => canonicalize(3n)).toThrow(TypeError)
        expect(canonicalize([3n])).toEqual('[null]')
        expect(canonicalize({ x: 3n })).toEqual('{}')
      } finally {
        if (originalDescriptor === undefined) {
          Reflect.deleteProperty(bigintPrototype, 'toJSON')
        } else {
          Object.defineProperty(bigintPrototype, 'toJSON', originalDescriptor)
        }
      }
    })
  })

  describe('object-property-inclusion-rules', () => {
    it('serializes-only-own-enumerable-string-keyed-properties', () => {
      const symbolKey = Symbol('s')
      const value = { [symbolKey]: 4, visible: 2 }
      Object.setPrototypeOf(value, { inherited: 1 })
      Object.defineProperty(value, 'hidden', { enumerable: false, value: 3 })

      expect(canonicalize(value)).toEqual('{"visible":2}')
    })

    it('propagates-exceptions-from-throwing-getters', () => {
      const value = {
        get x() {
          throw new Error('getter failed')
        },
      }

      expect(() => canonicalize(value)).toThrow('getter failed')
    })

    it.fails('matches-json-stringify-ordering-for-integer-like-object-keys', () => {
      // JSON.stringify follows Object.keys ordering for integer index keys.
      // oxlint-disable-next-line perfectionist/sort-objects
      expect(canonicalize({ 2: 'b', 10: 'a' })).toEqual('{"2":"b","10":"a"}')
    })

    it('matches-json-stringify-getter-side-effects-from-insertion-order-property-access', () => {
      const state = { touched: false }
      const value: Record<string, number> = {}

      Object.defineProperty(value, 'b', {
        enumerable: true,
        get() {
          state.touched = true
          return 1
        },
      })

      Object.defineProperty(value, 'a', {
        enumerable: true,
        get() {
          return state.touched ? 1 : 0
        },
      })

      // Canonical output order differs, but getter side effects should match JSON traversal semantics.
      expect(canonicalize(value)).toEqual('{"a":1,"b":1}')
    })

    it('keeps-the-original-key-list-but-reads-values-after-an-earlier-hook-mutates-them', () => {
      const value: Record<string, unknown> = {}
      value.z = {
        toJSON() {
          delete value.b
          value.a = 3
          value.added = 4
          return 1
        },
      }
      value.b = 2
      value.a = 0

      expect(canonicalize(value)).toEqual('{"a":3,"z":1}')
    })
  })

  describe('array-specific-edge-cases', () => {
    it('keeps-the-original-array-length-when-an-earlier-hook-shortens-it', () => {
      const value = [
        {
          toJSON() {
            value.length = 1
            return 7
          },
        },
        8,
      ]

      expect(canonicalize(value)).toEqual('[7,null]')
    })

    it('serializes-sparse-holes-as-null', () => {
      const input: unknown[] = []
      input.length = 2
      expect(canonicalize(input)).toEqual('[null,null]')
    })

    it('serializes-undefined-function-symbol-elements-as-null', () => {
      const input = [undefined, () => true, Symbol('x')]
      expect(canonicalize(input)).toEqual('[null,null,null]')
    })

    it('ignores-non-index-array-properties', () => {
      const input = Object.assign([1], { extra: 2 })
      expect(canonicalize(input)).toEqual('[1]')
    })

    it('serializes-indices-in-the-0-length-1-range', () => {
      const input = [1]
      input.length = 3
      expect(canonicalize(input)).toEqual('[1,null,null]')
    })
  })

  describe('array-proxy-length', () => {
    it.each([-1, -Infinity, Number.NaN, 0.5, 1.5, '1', { [Symbol.toPrimitive]: () => 1 }])(
      'visits-the-same-indices-as-json-stringify-for-length-%s',
      (length) => {
        const input = arrayProxyReportingLength(length)
        expect(canonicalize(input)).toEqual(JSON.stringify(input))
      },
    )

    it('propagates-a-typeerror-for-a-bigint-length', () => {
      const input = arrayProxyReportingLength(1n)
      expect(() => JSON.stringify(input)).toThrow(TypeError)
      expect(() => canonicalize(input)).toThrow(TypeError)
    })

    it('propagates-an-index-error-after-the-native-runtime-accepts-the-length', () => {
      const input = arrayProxyReportingLength(2 ** 24)
      expect(() => JSON.stringify(input)).toThrow('unexpected second index visit')
      expect(() => canonicalize(input)).toThrow('unexpected second index visit')
    })

    it('defers-unrepresentable-output-lengths-to-the-native-runtime', () => {
      const input = arrayProxyReportingLength(Infinity)
      expect(() => JSON.stringify(input)).toThrow(RangeError)
      expect(() => canonicalize(input)).toThrow(RangeError)
    })
  })

  describe('number-string-encoding-edge-cases', () => {
    it('serializes-nan-infinity-infinity-as-null', () => {
      expect(canonicalize([Number.NaN, Infinity, -Infinity])).toEqual('[null,null,null]')
    })

    it('serializes-0-as-0', () => {
      expect(canonicalize(-0)).toEqual('0')
    })

    it('escapes-lone-surrogates-with-unicode-escapes', () => {
      expect(canonicalize('\uD800')).toEqual(String.raw`"\ud800"`)
      expect(canonicalize('\uDEAD')).toEqual(String.raw`"\udead"`)
    })

    it('quotes-every-ascii-code-unit-like-native-json-in-keys-and-values', () => {
      for (let code = 0; code < 128; code += 1) {
        const value = String.fromCodePoint(code)
        const object = { [value]: value }
        expect(canonicalize(value)).toBe(JSON.stringify(value))
        expect(canonicalize(object)).toBe(JSON.stringify(object))
      }
    })

    it('escapes-control-characters-and-quote-backslash', () => {
      expect(canonicalize('\b\t\n\f\r\\"')).toEqual(String.raw`"\b\t\n\f\r\\\""`)
    })
  })

  describe('built-ins-and-wrappers', () => {
    it('unboxes-number-string-boolean-wrappers', () => {
      expect(canonicalize(new Object(3))).toEqual('3')
      expect(canonicalize(new Object('x'))).toEqual('"x"')
      expect(canonicalize(new Object(false))).toEqual('false')
    })

    it('applies-symbol-toprimitive-for-number-string-wrappers-as-json-stringify-does', () => {
      const numberWrapper: object = new Object(3)
      Object.assign(numberWrapper, { [Symbol.toPrimitive]: () => 7 })

      const stringWrapper: object = new Object('x')
      Object.assign(stringWrapper, { [Symbol.toPrimitive]: () => 'y' })

      expect(canonicalize(numberWrapper)).toEqual('7')
      expect(canonicalize(stringWrapper)).toEqual('"y"')
    })

    it('unboxes-a-tojson-result-even-if-the-wrapper-shadows-constructor', () => {
      const result: object = Object.defineProperty(new Object(7), 'constructor', { value: Object })
      const input = { toJSON: () => result }

      expect(canonicalize(input)).toEqual(JSON.stringify(input))
    })

    it('throws-when-a-boxed-number-returned-by-tojson-converts-to-bigint', () => {
      const result: object = Object.assign(new Object(7), { [Symbol.toPrimitive]: () => 8n })
      const input = { toJSON: () => result }

      expect(() => JSON.stringify(input)).toThrow(TypeError)
      expect(() => canonicalize(input)).toThrow(TypeError)
    })

    it('propagates-symbol-toprimitive-errors-for-number-string-wrappers', () => {
      const numberWrapper: object = new Object(3)
      Object.assign(numberWrapper, {
        [Symbol.toPrimitive]() {
          throw new Error('number primitive boom')
        },
      })

      const stringWrapper: object = new Object('x')
      Object.assign(stringWrapper, {
        [Symbol.toPrimitive]() {
          throw new Error('string primitive boom')
        },
      })

      expect(() => canonicalize(numberWrapper)).toThrow('number primitive boom')
      expect(() => canonicalize(stringWrapper)).toThrow('string primitive boom')
    })

    it('does-not-treat-symbol-tostringtag-spoofed-objects-as-boxed-primitives', () => {
      const fakeNumber = { [Symbol.toStringTag]: 'Number' }
      const fakeString = { [Symbol.toStringTag]: 'String' }
      const fakeBoolean = { [Symbol.toStringTag]: 'Boolean' }
      const fakeBigInt = { [Symbol.toStringTag]: 'BigInt' }

      expect(canonicalize(fakeNumber)).toEqual('{}')
      expect(canonicalize(fakeString)).toEqual('{}')
      expect(canonicalize(fakeBoolean)).toEqual('{}')
      expect(canonicalize(fakeBigInt)).toEqual('{}')
    })

    it('serializes-json-rawjson-values-as-raw-json', () => {
      const jsonWithRaw = JSON as {
        rawJSON?: (text: string) => unknown
      } & typeof JSON

      if (jsonWithRaw.rawJSON === undefined) {
        return
      }

      expect(canonicalize({ value: jsonWithRaw.rawJSON('1.2300') })).toEqual('{"value":1.2300}')
    })

    it('does-not-use-json-israwjson-to-brand-plain-objects', () => {
      const input = { rawJSON: '123' }
      const jsonWithRaw = JSON as {
        isRawJSON?: (value: unknown) => boolean
      } & typeof JSON
      const originalIsRawJSON = jsonWithRaw.isRawJSON

      jsonWithRaw.isRawJSON = () => true

      try {
        expect(canonicalize(input)).toEqual(JSON.stringify(input))
      } finally {
        if (originalIsRawJSON === undefined) {
          Reflect.deleteProperty(jsonWithRaw, 'isRawJSON')
        } else {
          jsonWithRaw.isRawJSON = originalIsRawJSON
        }
      }
    })

    it('serializes-date-using-date-prototype-tojson', () => {
      expect(canonicalize(new Date(Date.UTC(2006, 0, 2, 15, 4, 5)))).toEqual(
        '"2006-01-02T15:04:05.000Z"',
      )
    })

    it('serializes-invalid-date-as-null', () => {
      expect(canonicalize(new Date(Number.NaN))).toEqual('null')
      expect(canonicalize({ d: new Date(Number.NaN) })).toEqual('{"d":null}')
      expect(canonicalize([new Date(Number.NaN)])).toEqual('[null]')
    })

    it('serializes-map-set-weakmap-weakset-as-empty-objects-by-default', () => {
      expect(canonicalize(new Map([[1, 2]]))).toEqual('{}')
      expect(canonicalize(new Set([1]))).toEqual('{}')
      expect(canonicalize(new WeakMap([[{}, 2]]))).toEqual('{}')
      expect(canonicalize(new WeakSet([{}]))).toEqual('{}')
    })

    it('serializes-typed-arrays-with-numeric-elements-as-indexed-objects', () => {
      expect(canonicalize(new Uint8Array([1]))).toEqual('{"0":1}')
      expect(canonicalize(new Float64Array([1]))).toEqual('{"0":1}')
    })

    it('throws-for-bigint-typed-arrays', () => {
      expect(() => canonicalize(new BigInt64Array([1n]))).toThrow(TypeError)
      expect(() => canonicalize(new BigUint64Array([1n]))).toThrow(TypeError)
    })
  })

  describe('cycles-and-recursion-safety', () => {
    it('throws-typeerror-for-direct-cycles', () => {
      const value: { self?: unknown } = {}
      value.self = value
      expect(() => canonicalize(value)).toThrow(TypeError)
    })

    it('throws-typeerror-for-indirect-cycles', () => {
      const a: { b?: unknown } = {}
      const b: { a?: unknown } = {}
      a.b = b
      b.a = a
      expect(() => canonicalize(a)).toThrow(TypeError)
    })
  })
})
