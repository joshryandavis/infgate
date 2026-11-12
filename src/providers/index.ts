import { createDeepseekProvider } from './deepseek.ts'
import { createGenericProvider } from './generic.ts'
import { createOpencodeGoProvider, createOpencodeZenProvider } from './opencode.ts'
import { createOpenrouterProvider } from './openrouter.ts'
import type { ProviderFactory } from './types.ts'

/** Provider types by config `type`. Add a module here to add a provider. */
export const providerTypes: Record<string, ProviderFactory> = {
  deepseek: createDeepseekProvider,
  'opencode-go': createOpencodeGoProvider,
  'opencode-zen': createOpencodeZenProvider,
  openrouter: createOpenrouterProvider,
  openai: createGenericProvider,
  groq: createGenericProvider,
  fireworks: createGenericProvider,
}
