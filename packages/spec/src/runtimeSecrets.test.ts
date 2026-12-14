import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { MIN_SCRUBBABLE_SECRET_LENGTH, SecretVault, ShortSecretError } from './secrets.js';

const base = () => new SecretVault({ password: 'hunter2!', mfa_seed: 'JBSWY3DPEHPK3PXP' });

test('forTest accepts runtime names without a value, also when they are listed in names', () => {
  const v = base();
  const scoped = v.forTest(['password', 'code'], { runtime: ['code'] });
  assert.deepEqual(scoped.scope, ['code', 'password']);
  assert.deepEqual(scoped.runtimeNames, ['code']);
  assert.equal(scoped.hasRuntime('code'), false);
  assert.equal(scoped.placeholderFor('code'), '${secrets.code}');
  assert.deepEqual(v.forTest(['password'], { runtime: ['otp'] }).scope, ['otp', 'password']);
  // Without `runtime` an unknown name is still an error.
  assert.throws(() => v.forTest(['code']), /unknown secret "code"/);
});

test('resolve before setRuntime throws naming the runtime secret; after it types the value', () => {
  const scoped = base().forTest(['password'], { runtime: ['code'] });
  assert.throws(() => scoped.resolve('${secrets.code}'), /runtime secret "code" has no value yet.*save_as: code/);
  scoped.setRuntime('code', '493817');
  assert.equal(scoped.hasRuntime('code'), true);
  assert.equal(scoped.resolve('${secrets.password} ${secrets.code}'), 'hunter2! 493817');
});

test('setRuntime of an undeclared name throws, on scoped and unscoped vaults', () => {
  const v = base();
  const scoped = v.forTest(['password'], { runtime: ['code'] });
  assert.throws(() => scoped.setRuntime('other', '123456'), /"other" is not a runtime secret of this vault \(runtime secrets: code\)/);
  assert.throws(() => scoped.setRuntime('password', '123456'), /not a runtime secret/);
  assert.throws(() => v.setRuntime('code', '123456'), /runtime secrets: none/);
  assert.throws(() => v.forTest(['password']).setRuntime('code', '123456'), /runtime secrets: none/);
});

test('a runtime name may not shadow a secret that has a value, and must be a placeholder name', () => {
  assert.throws(() => base().forTest([], { runtime: ['password'] }), /runtime secret "password" has the same name/);
  assert.throws(() => base().forTest([], { runtime: ['a b'] }), /may only use letters/);
});

test('runtime values live in a per-scoped-vault overlay: two scoped vaults never see each other', () => {
  const v = base();
  const a = v.forTest(['password'], { runtime: ['code'] });
  const b = v.forTest(['password'], { runtime: ['code'] });
  a.setRuntime('code', '111111');
  b.setRuntime('code', '222222');
  assert.equal(a.resolve('${secrets.code}'), '111111');
  assert.equal(b.resolve('${secrets.code}'), '222222');
  // Each scrubs only its own runtime values (plus every base value).
  assert.equal(a.scrub('111111 222222 hunter2!'), '${secrets.code} 222222 ${secrets.password}');
  assert.equal(b.scrub('111111 222222 hunter2!'), '111111 ${secrets.code} ${secrets.password}');
  // The shared vault and a fresh scope never see runtime values.
  assert.equal(v.scrub('111111 222222'), '111111 222222');
  assert.deepEqual(v.names, ['mfa_seed', 'password']);
  const c = v.forTest(['password'], { runtime: ['code'] });
  assert.throws(() => c.resolve('${secrets.code}'), /no value yet/);
  assert.equal(c.scrub('111111'), '111111');
});

test('scrub after setRuntime: encoded forms, bytes, deep, cache invalidated on each set', () => {
  const scoped = base().forTest(['password'], { runtime: ['code'] });
  assert.equal(scoped.scrub('code 493817'), 'code 493817', 'not set yet');
  scoped.setRuntime('code', '493817');
  assert.equal(scoped.scrub('code 493817 for hunter2!'), 'code ${secrets.code} for ${secrets.password}');
  assert.equal(scoped.scrub('{"otp":"493817"}'), '{"otp":"${secrets.code}"}');
  assert.equal(scoped.scrubBytes(Buffer.from('x=493817')).toString(), 'x=${secrets.code}');
  assert.deepEqual(scoped.scrubDeep({ body: 'otp=493817', err: 'JBSWY3DPEHPK3PXP' }), { body: 'otp=${secrets.code}', err: '${secrets.mfa_seed}' });
  // A second code: the new one is scrubbed, the replaced one stays scrubbed.
  scoped.setRuntime('code', '550011');
  assert.equal(scoped.scrub('550011 / 493817'), '${secrets.code} / ${secrets.code}');
  assert.equal(scoped.resolve('${secrets.code}'), '550011');
});

test('runtime values must meet the minimum scrubbable length (codes are 4+ characters)', () => {
  assert.equal(MIN_SCRUBBABLE_SECRET_LENGTH, 3);
  const scoped = base().forTest([], { runtime: ['code'] });
  assert.throws(() => scoped.setRuntime('code', '12'), ShortSecretError);
  assert.throws(() => scoped.setRuntime('code', ''), ShortSecretError);
  assert.throws(() => scoped.setRuntime('code', 1234 as unknown as string), TypeError);
  assert.equal(scoped.hasRuntime('code'), false);
  scoped.setRuntime('code', '1234');
  assert.equal(scoped.scrub('pin 1234'), 'pin ${secrets.code}');
});

test('runtime values are never serialised', () => {
  const scoped = base().forTest(['password'], { runtime: ['code'] });
  scoped.setRuntime('code', '493817');
  assert.ok(!JSON.stringify(scoped).includes('493817'));
  assert.deepEqual(JSON.parse(JSON.stringify(scoped)), { code: '${secrets.code}', mfa_seed: '${secrets.mfa_seed}', password: '${secrets.password}' });
  assert.ok(!inspect(scoped).includes('493817'));
});

test('a nested scope keeps the parent scope rule and copies the parent runtime values', () => {
  const scoped = base().forTest(['password'], { runtime: ['code', 'otp'] });
  scoped.setRuntime('code', '493817');
  scoped.setRuntime('otp', '111111');
  scoped.setRuntime('otp', '222222');
  const child = scoped.forTest(['password'], { runtime: ['code'] });
  assert.equal(child.resolve('${secrets.code}'), '493817', 'a redeclared runtime name inherits its value');
  assert.equal(child.scrub('493817 111111 222222'), '${secrets.code} ${secrets.otp} ${secrets.otp}', 'every parent value stays scrubbed');
  // A copy: later sets do not cross between parent and child.
  child.setRuntime('code', '777777');
  assert.equal(scoped.resolve('${secrets.code}'), '493817');
  scoped.setRuntime('code', '888888');
  assert.equal(child.resolve('${secrets.code}'), '777777');
  assert.equal(child.scrub('493817'), '${secrets.code}');
  // A child without runtime names still scrubs the parent's values.
  assert.equal(scoped.forTest(['password']).scrub('x 222222'), 'x ${secrets.otp}');
  // A fresh scope from the env vault starts empty.
  assert.throws(() => base().forTest(['password'], { runtime: ['code'] }).resolve('${secrets.code}'), /no value yet/);
  assert.throws(() => scoped.forTest([], { runtime: ['other'] }), /outside this vault's scope/);
});
