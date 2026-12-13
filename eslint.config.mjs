import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'drivers/**', '.beads/**', '.codegraph/**', 'coverage/**', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Security baseline: never build shell strings. Use spawn/execFile with argument arrays.
      'no-restricted-imports': ['error', { paths: [{ name: 'child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array (see packages/devices/src/process.ts).' }, { name: 'node:child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array.' }] }],
      'no-restricted-properties': ['error', { property: 'dangerouslySetInnerHTML', message: 'Render text, not HTML (finalrun #129).' }],
      'no-restricted-syntax': ['error', { selector: "Property[key.name='shell'][value.value=true]", message: 'shell: true is forbidden (artemis #55/#99/#139).' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
