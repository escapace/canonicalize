import { glob } from 'node:fs/promises'
import { defineConfig } from 'vitest/config'
import packageJson from '../package.json' with { type: 'json' }

const projectName = 'neutral-bench'

const browserBenchmarks = glob('**/*.browser.bench.{js,cjs,mjs,jsx,ts,cts,mts,tsx}', {
  cwd: import.meta.dirname,
})
const firstBrowserBenchmark = await browserBenchmarks.next()
await browserBenchmarks.return?.()
if (firstBrowserBenchmark.done !== true) {
  throw new Error(
    `${firstBrowserBenchmark.value} needs a real-browser project in perf/vitest.config.ts`,
  )
}

export default defineConfig({
  define: {
    __ENVIRONMENT__: JSON.stringify('production'),
    __PLATFORM__: JSON.stringify('neutral'),
    __VERSION__: JSON.stringify(packageJson.version),
    __VITEST_PROJECT__: JSON.stringify(projectName),
  },
  test: {
    benchmark: { include: ['perf/**/+([a-zA-Z0-9-])?(.node).bench.?(c|m)[jt]s?(x)'] },
    environment: 'node',
    // Measure native ESM imports, not Vitest's per-call export getter wrappers.
    experimental: { viteModuleRunner: false },
    name: projectName,
    testTimeout: 30_000,
  },
})
