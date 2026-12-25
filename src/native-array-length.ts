import { stringify } from './canonical-output.ts'

const NativeError = Error
const NativeProxy = Proxy

const firstIndex = /* @__PURE__ */ new NativeError(
  'Reached the first index of the JSON array length probe',
)

// A performance threshold, not a limit: at this length even the smallest text exceeds
// 33 million code units. Let the runtime reject lengths it knows cannot fit.
export const largeArrayLength: number = 2 ** 24

export function checkNativeArrayLength(length: number): void {
  const probe = new NativeProxy([], {
    get(_target, key) {
      if (key === 'toJSON') return undefined
      if (key === 'length') return length
      // Stop even on engines that would attempt to serialize the whole array.
      throw firstIndex
    },
  })

  try {
    stringify(probe)
  } catch (error) {
    if (error === firstIndex) return
    throw error
  }
  throw new NativeError('Array length probe did not reach the first element')
}
