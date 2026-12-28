/**
 * The plan of `apollo-run run --dry-run` as text (openspec/specs/cli-setup, "Dry run"): the same
 * data as the JSON document of `--dry-run --json` (RunPlanJson of @apollo-run/runner), laid out for
 * a person. The plan's problems are not part of this text: the command writes them to stderr as it
 * writes a run's.
 */
import type { RunPlanJson } from '@apollo-run/runner';

/** Fixed-width columns, the last one unpadded. */
function table(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ').trimEnd()).join('\n') + '\n';
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const yesNo = (b: boolean): string => (b ? 'yes' : 'no');
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** `label` in a column, then its value. */
const row = (label: string, value: string): string => `${label.padEnd(10)} ${value}\n`;

export function formatRunPlan(plan: RunPlanJson): string {
  let text = 'Dry run: no device is leased, nothing is installed, no model is called and nothing is written.\n\n';

  const ws = plan.workspace;
  if (ws) text += row('workspace', `${ws.root} (tests: ${ws.testsDir}; config: ${ws.config ?? 'none'})`);
  const env = plan.env;
  if (env) {
    text += row('env', `${env.name}${env.file ? ` (${env.file})` : ''}`);
    const apps = (['android', 'ios'] as const)
      .filter((p) => env.app[p] !== null || env.appFile[p] !== null)
      .map((p) => `${p} ${env.app[p] ?? 'no app id'}${env.appFile[p] ? ` (build ${env.appFile[p]})` : ''}`);
    text += row('app', apps.join('; ') || 'none named in the env');
  }
  text += row('platform', plan.platform ?? 'each test leases a device of its own platform');
  const { source, roles } = plan.models;
  if (source) {
    text += row('models', source.file ? `${source.file} (${source.kind}, ${source.trusted ? 'trusted' : 'untrusted'})` : 'no config file');
    for (const [role, model] of Object.entries(roles)) text += `  ${role.padEnd(10)} ${model ? model.model : 'none'}\n`;
  }
  const l = plan.limits;
  const caps = [
    ...(l.maxCostUsd !== null ? [usd(l.maxCostUsd)] : []),
    ...(l.timeoutS !== null ? [`${l.timeoutS} s`] : []),
    ...(l.maxActions !== null ? [count(l.maxActions, 'action')] : []),
  ];
  text += row('limits', `the run ${l.maxRunCostUsd !== null ? usd(l.maxRunCostUsd) : 'no cost limit'}; each test ${caps.length ? `at most ${caps.join(', ')}` : 'its own or the defaults'}`);
  const o = plan.options;
  text += row(
    'options',
    [
      `profile ${o.profile}`,
      `shards ${o.shards}`,
      `cache ${o.cache}`,
      `install the app: ${yesNo(o.install)}`,
      ...(o.strict ? ['strict'] : []),
      ...(o.captureNetwork ? ['capture network'] : []),
      ...(o.recordVideo ? ['record video'] : []),
      ...(o.allow.length ? [`allow ${o.allow.join(', ')}`] : []),
      ...(o.lastFailed ? ['last failed only'] : []),
    ].join('; '),
  );
  text += row('artifacts', `${plan.artifactsDir} (not created by a dry run)`);

  if (plan.tests.length) {
    // A run that could not start would run nothing: the list is then only what was selected. With
    // --fail-on-no-device as the only error it does start, and ends with that exit code.
    const errors = plan.problems.filter((p) => !p.warning);
    const starts = plan.ready || (errors.every((p) => p.code === 'no_usable_device') && plan.tests.some((t) => t.device.usable));
    text += `\n${count(plan.tests.length, 'test')} ${starts ? 'would run' : 'selected'}:\n`;
    text += table([
      ['ID', 'FILE', 'RETRIES', 'LIMITS', 'DEVICE'],
      ...plan.tests.map((t) => [
        t.id,
        t.file,
        String(t.retries),
        t.limits ? `${t.limits.timeoutS} s, ${usd(t.limits.maxCostUsd)}, ${count(t.limits.maxActions, 'action')}` : 'invalid',
        t.device.usable ? t.device.ids.join(', ') : `none: ${t.device.reason ?? 'no usable device'}`,
      ]),
    ]);
  }
  if (plan.skipped.length) {
    text += `\n${plan.skipped.length} skipped:\n`;
    for (const s of plan.skipped) text += `  ${s.id}: ${s.reason}\n`;
  }
  if (plan.excludedByTags) text += `\n${plan.excludedByTags} left out by the tag filters.\n`;
  if (plan.devices?.length) {
    text += '\nDevices:\n';
    text += table([
      ['ID', 'PLATFORM', 'KIND', 'NAME', 'STATE', 'USABLE'],
      ...plan.devices.map((d) => [d.id, d.platform, d.kind, d.name, d.state, yesNo(d.usable)]),
    ]);
  } else if (plan.devices) {
    text += '\nDevices: none listed.\n';
  }
  return `${text}\n${plan.message}\n`;
}
