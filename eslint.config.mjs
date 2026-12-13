import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

// Security baseline (packages/security/README.md "Lint rules"). These are AST
// selectors, so they catch the obvious spellings, not every alias: a value
// passed through a variable (`const o = { shell: true }` is caught, but
// `opts[k] = v` is not) or a renamed import of exec can still slip through.
// packages/security/src/lint.test.ts pins what is caught.
const SHELLS = '/^(sh|bash|zsh|dash|ksh|fish|cmd|cmd\\.exe|powershell|powershell\\.exe|pwsh)$/';
const SPAWNERS = '/^(spawn|spawnSync|execFile|execFileSync|fork|run|runChecked)$/';
const securitySyntax = [
  { selector: "Property[key.name='shell']:not([value.value=false])", message: 'shell must be false: spawn with an argument array (artemis #55/#99/#139).' },
  { selector: "Property[key.value='shell']:not([value.value=false])", message: 'shell must be false: spawn with an argument array (artemis #55/#99/#139).' },
  { selector: 'CallExpression[callee.name=/^exec(Sync)?$/]', message: 'exec/execSync run a shell string. Use run() from @appolo/security.' },
  { selector: 'CallExpression[callee.property.name=/^execSync$/]', message: 'execSync runs a shell string. Use run() from @appolo/security.' },
  { selector: 'CallExpression[callee.property.name=/^exec$/][callee.object.name=/^(cp|child_?process|childProcess|proc)$/i]', message: 'child_process.exec runs a shell string. Use run() from @appolo/security.' },
  { selector: "MemberExpression[object.callee.name='require'][object.arguments.0.value=/^(node:)?child_process$/][property.name=/^exec(Sync)?$/]", message: 'child_process.exec runs a shell string. Use run() from @appolo/security.' },
  { selector: `CallExpression[callee.name=${SPAWNERS}][arguments.0.value=${SHELLS}]`, message: 'Do not spawn a shell; run the program directly with an argument array.' },
  { selector: `CallExpression[callee.property.name=${SPAWNERS}][arguments.0.value=${SHELLS}]`, message: 'Do not spawn a shell; run the program directly with an argument array.' },
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Render text, not HTML (finalrun #129).' },
  { selector: "Property[key.name='dangerouslySetInnerHTML']", message: 'Render text, not HTML (finalrun #129).' },
  { selector: 'AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]', message: 'Set textContent, not innerHTML (finalrun #129).' },
  { selector: "CallExpression[callee.property.name='insertAdjacentHTML']", message: 'Build DOM nodes with textContent, not HTML strings.' },
  { selector: "CallExpression[callee.object.name='document'][callee.property.name=/^write(ln)?$/]", message: 'document.write takes HTML strings.' },
];

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'drivers/**', '.beads/**', '.codegraph/**', 'coverage/**', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Security baseline: never build shell strings. Use spawn/execFile with argument arrays.
      'no-restricted-imports': ['error', { paths: [{ name: 'child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array (see @appolo/security run()).' }, { name: 'node:child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array.' }] }],
      'no-restricted-properties': ['error', { property: 'dangerouslySetInnerHTML', message: 'Render text, not HTML (finalrun #129).' }],
      'no-restricted-syntax': ['error', ...securitySyntax],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
