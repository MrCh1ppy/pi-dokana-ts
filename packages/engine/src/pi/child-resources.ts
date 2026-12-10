import { createExtensionRuntime } from '@earendil-works/pi-coding-agent';
import type { LoadExtensionsResult, ResourceLoader } from '@earendil-works/pi-coding-agent';

export function childResourceLoader(systemPrompt: string): ResourceLoader {
  const emptyExtensions = (): LoadExtensionsResult => ({
    extensions: [],
    errors: [],
    runtime: createExtensionRuntime(),
  });
  let extensions = emptyExtensions();

  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources(paths) {
      const keys = ['skillPaths', 'promptPaths', 'themePaths'] as const;
      if (
        Reflect.ownKeys(paths).some((key) => !keys.some((allowed) => allowed === key)) ||
        keys.some((key) => {
          const entries = paths[key];
          return entries !== undefined && (!Array.isArray(entries) || entries.length !== 0);
        })
      ) {
        throw new Error('Dokana child does not support extension resource discovery');
      }
    },
    reload(options) {
      if (options && (options.resolveProjectTrust !== undefined || Reflect.ownKeys(options).length))
        return Promise.reject(
          new Error('Dokana child does not support resource discovery options'),
        );
      extensions = emptyExtensions();
      return Promise.resolve();
    },
  };
}
