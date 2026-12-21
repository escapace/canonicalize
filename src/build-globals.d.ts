declare global {
  const __ENVIRONMENT__: 'development' | 'production' | 'staging' | 'testing' | undefined
  const __PLATFORM__: 'browser' | 'neutral' | 'node' | undefined
  const __VERSION__: string | undefined
}

export {}
