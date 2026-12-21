import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Prompt files live in `packages/agent/prompts`, next to `src` and `dist`. */
const PROMPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'prompts');
const cache = new Map<string, string>();

export type PromptName = 'planner' | 'planner-batching' | 'grounder' | 'verifier';

/** The prompt template without its leading attribution comment. */
export function loadPrompt(name: PromptName): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = readFileSync(resolve(PROMPTS_DIR, `${name}.md`), 'utf8').replace(/^<!--[\s\S]*?-->\s*/, '');
    cache.set(name, text);
  }
  return text;
}

/** Replace every `{{key}}`; an unknown placeholder is a bug, so it throws. */
export function renderPrompt(name: PromptName, vars: Record<string, string>): string {
  return loadPrompt(name).replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = vars[key];
    if (value === undefined) throw new Error(`prompt ${name}: no value for {{${key}}}`);
    return value;
  });
}
