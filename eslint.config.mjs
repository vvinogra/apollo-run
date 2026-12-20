import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

// Security baseline (packages/security/README.md "Lint rules"). These are AST
// selectors, so they catch the obvious spellings, not every alias: a value
// passed through a variable (`const o = { shell: true }` is caught, but
// `opts[k] = v` or `const o = { [k]: true }` outside a spawn call is not), a
// shell name held in a variable, or a renamed import of exec can still slip
// through.
// packages/security/src/lint.test.ts pins what is caught.
// A shell by name or by path (`/bin/sh`, `C:\\Windows\\System32\\cmd.exe`); \x2F is `/`, \x5C is `\`.
const SHELLS = '/^(.*[\\x2F\\x5C])?(sh|bash|zsh|dash|ksh|mksh|ash|csh|tcsh|fish|busybox|cmd|powershell|pwsh)(\\.exe)?$/i';
// Programs that run their arguments as another command (`env sh -c ...`).
const WRAPPERS = '/^(.*[\\x2F\\x5C])?(env|nice|nohup|timeout|xargs|sudo|doas|setsid|stdbuf|time|script|su|start|runuser)(\\.exe)?$/i';
const ADB = '/^(.*[\\x2F\\x5C])?adb(\\.exe)?$/i';
const SPAWNERS = '/^(spawn|spawnSync|execFile|execFileSync|fork|run|runChecked)$/';
const SHELL_MSG = 'Do not spawn a shell; run the program directly with an argument array.';
// Both `spawn(...)` and `cp.spawn(...)` / `sec.run(...)`.
const CALLERS = [`CallExpression[callee.name=${SPAWNERS}]`, `CallExpression[callee.property.name=${SPAWNERS}]`];
const securitySyntax = [
  { selector: "Property[key.name='shell']:not([value.value=false])", message: 'shell must be false: spawn with an argument array (artemis #55/#99/#139).' },
  { selector: "Property[key.value='shell']:not([value.value=false])", message: 'shell must be false: spawn with an argument array (artemis #55/#99/#139).' },
  { selector: 'CallExpression[callee.name=/^exec(Sync)?$/]', message: 'exec/execSync run a shell string. Use run() from @apollo-run/security.' },
  { selector: 'CallExpression[callee.property.name=/^execSync$/]', message: 'execSync runs a shell string. Use run() from @apollo-run/security.' },
  { selector: 'CallExpression[callee.property.name=/^exec$/][callee.object.name=/^(cp|child_?process|childProcess|proc)$/i]', message: 'child_process.exec runs a shell string. Use run() from @apollo-run/security.' },
  { selector: "MemberExpression[object.callee.name='require'][object.arguments.0.value=/^(node:)?child_process$/][property.name=/^exec(Sync)?$/]", message: 'child_process.exec runs a shell string. Use run() from @apollo-run/security.' },
  { selector: "CallExpression[callee.property.value=/^exec(Sync)?$/]", message: 'exec/execSync run a shell string. Use run() from @apollo-run/security.' },
  ...CALLERS.flatMap((c) => [
    // spawn('sh'), spawn('/bin/sh'), spawn(`sh`)
    { selector: `${c}[arguments.0.value=${SHELLS}]`, message: SHELL_MSG },
    { selector: `${c}[arguments.0.type='TemplateLiteral'][arguments.0.quasis.length=1][arguments.0.quasis.0.value.cooked=${SHELLS}]`, message: SHELL_MSG },
    // spawn('env', ['sh', '-c', ...]) and other command wrappers
    { selector: `${c}[arguments.0.value=${WRAPPERS}] > ArrayExpression > Literal[value=${SHELLS}]`, message: SHELL_MSG },
    // { [k]: true }: a computed option key cannot be checked for `shell`.
    { selector: `${c} > ObjectExpression > Property[computed=true]`, message: 'Use literal option keys in spawn options so lint can check `shell`.' },
    // execFile('adb', ['shell', `monkey -p ${p}`]): adb joins the words and runs them through the device sh.
    { selector: `${c}[arguments.0.value=${ADB}] > ArrayExpression > Literal[value='shell'] ~ TemplateLiteral[expressions.length>0]`, message: 'adb shell runs its words through the device shell; build them with AdbShellPolicy / adbShellArgs.' },
    { selector: `${c}[arguments.0.value=${ADB}] > ArrayExpression > Literal[value='shell'] ~ BinaryExpression[operator='+']`, message: 'adb shell runs its words through the device shell; build them with AdbShellPolicy / adbShellArgs.' },
  ]),
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Render text, not HTML (finalrun #129).' },
  { selector: "Property[key.name='dangerouslySetInnerHTML']", message: 'Render text, not HTML (finalrun #129).' },
  { selector: 'AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]', message: 'Set textContent, not innerHTML (finalrun #129).' },
  { selector: "CallExpression[callee.property.name='insertAdjacentHTML']", message: 'Build DOM nodes with textContent, not HTML strings.' },
  { selector: "CallExpression[callee.object.name='document'][callee.property.name=/^write(ln)?$/]", message: 'document.write takes HTML strings.' },
];

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'drivers/**', '.beads/**', '.codegraph/**', 'coverage/**', '.npm-package/**', '**/*.d.ts', 'examples/flutter/app/**', 'examples/react-native/app/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Security baseline: never build shell strings. Use spawn/execFile with argument arrays.
      'no-restricted-imports': ['error', { paths: [{ name: 'child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array (see @apollo-run/security run()).' }, { name: 'node:child_process', importNames: ['exec', 'execSync'], message: 'Use spawn/execFile with an argument array.' }] }],
      'no-restricted-properties': ['error', { property: 'dangerouslySetInnerHTML', message: 'Render text, not HTML (finalrun #129).' }],
      'no-restricted-syntax': ['error', ...securitySyntax],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
