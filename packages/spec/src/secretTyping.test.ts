import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile } from './compile.js';
import { emptyEnv, resolveEnv } from './env.js';
import { SpecError } from './errors.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

test('typing a password: the prompt shows the placeholder, the device gets the real value', async () => {
  const root = await makeTree({
    '.appolo/env/dev.yaml': yaml('variables:', '  base_url: https://dev.example.com', 'secrets:', '  password: ${APP_PASSWORD}'),
    '.appolo/flows/login.yaml': yaml('params: [password]', 'steps: ["Enter ${params.password} in the password field"]'),
    '.appolo/tests/login.yaml': yaml(
      'name: Login',
      'steps:',
      '  - Open ${variables.base_url}',
      '  - Enter ${secrets.password} in the password field',
      '  - flow: login',
      '    with: { password: "${secrets.password}" }',
    ),
  });
  const workspace = workspaceAt(root);
  const env = await resolveEnv(workspace, 'dev', { processEnv: { APP_PASSWORD: 'hunter2!' } });
  const [tc] = await compileTestFile(path.join(root, '.appolo/tests/login.yaml'), { workspace, env });
  const step = tc!.steps[1]!;
  assert.equal(step.kind, 'action');
  const prompt = step.kind === 'action' ? step.text : '';

  // Variables are substituted at load time; secrets are not.
  assert.equal(tc!.steps[0]!.kind === 'action' && tc!.steps[0]!.text, 'Open https://dev.example.com');
  assert.equal(prompt, 'Enter ${secrets.password} in the password field');
  assert.doesNotMatch(JSON.stringify(tc), /hunter2/);
  assert.deepEqual(tc!.secrets, ['password']);

  // Device typing resolves it; anything read back is scrubbed.
  assert.equal(env.vault.resolve('${secrets.password}'), 'hunter2!');
  assert.equal(env.vault.scrub('EditText text="hunter2!"'), 'EditText text="${secrets.password}"');
  const viaFlow = tc!.steps[2]!;
  assert.equal(viaFlow.kind === 'action' && viaFlow.text, 'Enter ${secrets.password} in the password field');
});

test('an unknown secret or variable is an error with its line', async () => {
  const root = await makeTree({ 't.yaml': yaml('name: x', 'steps:', '  - Type ${secrets.pasword}', '  - Open ${variables.url}') });
  const err = await compileTestFile(path.join(root, 't.yaml'), { env: emptyEnv() }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.deepEqual(err.issues.map((i) => i.line), [3, 4]);
  assert.match(err.message, /unknown secret \$\{secrets\.pasword\}/);
  assert.match(err.message, /unknown variable \$\{variables\.url\}/);
});

test('references without any env say how to add one', async () => {
  const root = await makeTree({ 't.yaml': yaml('name: x', 'steps: ["Type ${secrets.pw}"]') });
  await assert.rejects(compileTestFile(path.join(root, 't.yaml')), /needs an environment, but none is selected/);
});
