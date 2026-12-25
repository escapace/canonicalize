import { defineConfig, type RolldownOptions } from 'rolldown'
import { dts } from 'rolldown-plugin-dts'
import packageJson from './package.json' with { type: 'json' }

const manifest: {
  name: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
} = packageJson
const dependencies = [
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
]
const external = (id: string) =>
  dependencies.some((name) => id === name || id.startsWith(`${name}/`))

const neutralBuild = {
  external,
  input: 'src/index.ts',
  output: {
    cleanDir: true,
    dir: 'lib/neutral',
    format: 'esm',
    // Keep the two entry implementations separate so downstream bundles can omit either one.
    preserveModules: true,
    preserveModulesRoot: 'src',
    sourcemap: true,
    sourcemapExcludeSources: true,
  },
  platform: 'neutral',
  resolve: { mainFields: ['module', 'main'] },
  transform: {
    define: {
      __ENVIRONMENT__: '"production"',
      __PLATFORM__: '"neutral"',
      __VERSION__: JSON.stringify(packageJson.version),
    },
    target: ['es2020'],
  },
  tsconfig: './tsconfig.json',
} satisfies RolldownOptions

const declarations = {
  external,
  input: ['src/index.ts'],
  output: { cleanDir: true, dir: 'lib/types', format: 'esm' },
  platform: 'neutral',
  plugins: [dts({ dtsOnly: true, tsconfig: 'tsconfig-build.json' })],
} satisfies RolldownOptions

export default defineConfig([neutralBuild, declarations])
