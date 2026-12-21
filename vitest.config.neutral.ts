import { defineProject, mergeConfig } from 'vitest/config'
import packageJson from './package.json' with { type: 'json' }
import { projectDefaults } from './vitest.config.ts'

export default mergeConfig(
  projectDefaults,
  defineProject({
    define: {
      __ENVIRONMENT__: JSON.stringify('development'),
      __PLATFORM__: JSON.stringify('neutral'),
      __VERSION__: JSON.stringify(packageJson.version),
      __VITEST_PROJECT__: JSON.stringify('neutral'),
    },
    oxc: { target: 'es2020' },
    test: {
      environment: 'node',
      include: ['{src,test}/**/+([a-zA-Z0-9-]).{test,spec}.?(c|m)[jt]s?(x)'],
      name: 'neutral',
    },
  }),
)
