/**
 * `apollo-run mcp install` / `uninstall`: add the apollo MCP server to a coding agent's config (or take
 * it out again), and optionally copy the apollo skills where the agent reads skills.
 *
 * Everything is planned before anything is written: a config that does not parse, a symlink that
 * leads out of the home directory and the project, or a skill that cannot be read stops the command
 * with nothing written. Only our entry changes; the rest of the file is kept, and the file is backed
 * up to `~/.apollo/backups/` before it is rewritten (never next to it: no `.bak` in the project).
 */
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_CLIENTS, MCP_SERVER_NAME, type ClientId, type InstallEnv, type InstallScope, type McpClient, type ServerCommand } from './clients.js';
import { allowedRoots, backupDirOf, inside, InstallError, prepareBackupDir, readTarget, realLocation, removeFileAndEmptyDir, resolveTarget, writeTarget, type Target } from './files.js';
import { describeJsonEntry, removeJsonServer, upsertJsonServer } from './json-config.js';
import { removeTomlServer, upsertTomlServer } from './toml-config.js';

/** The skills this repository ships, in `skills/<name>/SKILL.md`. */
export const BUNDLED_SKILLS = ['apollo-generate-test', 'apollo-test-and-fix', 'apollo-use-cli', 'apollo-explore-app', 'apollo-reproduce-bug', 'apollo-fix-app'] as const;

/**
 * `skills/` shipped with this code: next to `dist/` in the npm package `apollo-run` (`dist/bin.js`
 * and its chunks, all in `dist/`), else at the root of the checkout this module runs from
 * (dist/install/ -> root).
 */
export function bundledSkillsDir(): string {
  const packaged = fileURLToPath(new URL('../skills/', import.meta.url));
  if (existsSync(path.join(packaged, BUNDLED_SKILLS[0], 'SKILL.md'))) return packaged;
  return fileURLToPath(new URL('../../../../skills/', import.meta.url));
}

export interface InstallOptions {
  client: ClientId;
  /** Default: user (every client has one). */
  scope?: InstallScope;
  /** How the client starts the server (install only). */
  server?: ServerCommand;
  /** Plan and report, write nothing. */
  dryRun?: boolean;
  /** Also copy (install) or remove (uninstall) the bundled skills, for clients with a skills dir. */
  withSkills?: boolean;
  /** Where the skills are read from. Default: `bundledSkillsDir()`. */
  skillsDir?: string;
  env: InstallEnv;
}

/** `kept`: an existing file left in place; `skipped`: a file not written (a note says why). */
export type FileAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'absent' | 'kept' | 'skipped';

export interface FileReport {
  path: string;
  kind: 'config' | 'skill';
  action: FileAction;
  /** Where the previous content was saved; on a dry run, the directory it would be saved in. */
  backup?: string;
  /** Lines removed (`- `) and added (`+ `) in our part of the file. Values the user set are not shown. */
  preview: string[];
}

export interface InstallReport {
  client: ClientId;
  clientName: string;
  scope: InstallScope;
  dryRun: boolean;
  files: FileReport[];
  notes: string[];
}

/** One planned file change. */
interface Plan {
  target: Target;
  kind: 'config' | 'skill';
  action: FileAction;
  previous?: string;
  content?: string;
  /** Remove the file (and its directory when left empty) instead of writing it. */
  remove?: boolean;
  /** Mode of a file the plan creates. */
  newMode: number;
  preview: string[];
}

function clientAndScope(opts: InstallOptions): { client: McpClient; scope: InstallScope } {
  const client = MCP_CLIENTS[opts.client];
  const scope = opts.scope ?? client.scopes[0] ?? 'user';
  if (!client.scopes.includes(scope)) {
    throw new InstallError(`${client.name} has no ${scope} config; use --scope ${client.scopes.join(' or ')}`);
  }
  // A relative home or project dir would put the file wherever the process happens to run.
  if (!path.isAbsolute(opts.env.cwd)) throw new InstallError(`the project directory must be an absolute path, got "${opts.env.cwd}"`);
  if (!path.isAbsolute(opts.env.home)) throw new InstallError('no home directory (HOME is not an absolute path)');
  return { client, scope };
}

const prefixed = (sign: '-' | '+', lines: readonly string[]): string[] => lines.map((l) => `${sign} ${l}`);

/** Plans the config file change: our entry set (install) or deleted (uninstall). */
async function planConfig(client: McpClient, scope: InstallScope, opts: InstallOptions, roots: readonly string[], install: boolean): Promise<Plan> {
  const file = client.configPath(scope, opts.env);
  const target = await resolveTarget(file, roots);
  const previous = await readTarget(target);
  // A UTF-8 byte order mark (Windows editors write one) is set aside and put back.
  const bom = previous?.startsWith('\uFEFF') === true ? '\uFEFF' : '';
  const text = (previous ?? '').slice(bom.length);
  // A user-scope file may hold credentials of other servers: create it private, as `claude mcp add` does.
  const newMode = scope === 'user' ? 0o600 : 0o644;
  const base = { target, kind: 'config' as const, newMode, ...(previous !== undefined ? { previous } : {}) };
  if (client.format.kind === 'json') {
    const { container } = client.format;
    if (install) {
      if (!opts.server) throw new InstallError('install needs the server command');
      const entry = client.entry(opts.server, scope);
      const edit = upsertJsonServer(text, file, container, MCP_SERVER_NAME, entry);
      const shown = new Set(Object.keys(entry));
      const preview =
        edit.action === 'unchanged'
          ? []
          : [...(edit.before ? prefixed('-', describeJsonEntry(edit.before, shown)) : []), ...prefixed('+', describeJsonEntry(edit.after, shown))];
      const action: FileAction = edit.action === 'unchanged' ? 'unchanged' : previous === undefined ? 'created' : 'updated';
      return { ...base, action, content: bom + edit.content, preview: preview.length ? [`${container}.${MCP_SERVER_NAME}:`, ...preview] : [] };
    }
    if (previous === undefined) return { ...base, action: 'absent', preview: [] };
    const edit = removeJsonServer(text, file, container, MCP_SERVER_NAME);
    const shown = new Set(['type', 'command', 'args']);
    return {
      ...base,
      action: edit.action === 'removed' ? 'removed' : 'absent',
      content: bom + edit.content,
      preview: edit.action === 'removed' ? [`${container}.${MCP_SERVER_NAME}:`, ...prefixed('-', describeJsonEntry(edit.before, shown))] : [],
    };
  }
  const { table } = client.format;
  if (install) {
    if (!opts.server) throw new InstallError('install needs the server command');
    const edit = upsertTomlServer(text, file, table, MCP_SERVER_NAME, client.entry(opts.server, scope));
    const action: FileAction = edit.action === 'unchanged' ? 'unchanged' : previous === undefined ? 'created' : 'updated';
    return { ...base, action, content: bom + edit.content, preview: [...prefixed('-', edit.removed), ...prefixed('+', edit.added)] };
  }
  if (previous === undefined) return { ...base, action: 'absent', preview: [] };
  const edit = removeTomlServer(text, file, table, MCP_SERVER_NAME);
  return { ...base, action: edit.action === 'removed' ? 'removed' : 'absent', content: bom + edit.content, preview: prefixed('-', edit.removed) };
}

/** A bundled skill's SKILL.md: a regular file (never followed through a symlink). */
async function readSkill(dir: string, name: string): Promise<string> {
  const file = path.join(dir, name, 'SKILL.md');
  const st = await lstat(file).catch(() => undefined);
  if (!st?.isFile()) throw new InstallError(`skill ${name} not found at ${file} (the skills ship with a checkout of apollo-run)`);
  return readFile(file, 'utf8');
}

/** A directory's real path (the path itself when it does not exist). */
async function realDir(dir: string): Promise<string> {
  return realpath(dir).catch(() => path.resolve(dir));
}

async function planSkills(client: McpClient, scope: InstallScope, opts: InstallOptions, roots: readonly string[], install: boolean): Promise<{ plans: Plan[]; notes: string[] }> {
  if (!opts.withSkills) return { plans: [], notes: [] };
  if (!client.skillsDir) {
    const source = opts.skillsDir ?? bundledSkillsDir();
    return {
      plans: [],
      notes: [`Skills were not ${install ? 'copied' : 'removed'}: this installer handles Claude Code's skills folder only. Copy ${path.join(source, 'apollo-*')} to ${client.name}'s skills folder yourself.`],
    };
  }
  const source = opts.skillsDir ?? bundledSkillsDir();
  const dest = client.skillsDir(scope, opts.env);
  const checkout = await realDir(path.dirname(path.resolve(source)));
  const plans: Plan[] = [];
  const notes: string[] = [];
  for (const name of BUNDLED_SKILLS) {
    const bundled = await readSkill(source, name);
    const file = path.join(dest, name, 'SKILL.md');
    if (!install && !(await lstat(file).then(() => true, () => false))) {
      plans.push({ target: { path: file, real: path.resolve(file), exists: false }, kind: 'skill', action: 'absent', newMode: 0o644, preview: [] });
      continue;
    }
    const real = await realLocation(file);
    // In the apollo-run checkout the skills come from (through a symlink, or a project that is the
    // checkout): the file may be the bundled skill itself, so it is neither written nor removed.
    if (real !== undefined && inside(real, checkout)) {
      plans.push({ target: { path: file, real, exists: true }, kind: 'skill', action: install ? 'skipped' : 'kept', newMode: 0o644, preview: [] });
      notes.push(`${file} was ${install ? 'not written' : 'left in place'}: it is in the apollo-run checkout the skills come from (${real}).`);
      continue;
    }
    // Any other symlink on the way (a dotfiles folder) is treated alike by install and uninstall:
    // followed when it leads inside the home directory or the project, refused when it leads elsewhere.
    const target = await resolveTarget(file, roots);
    const previous = await readTarget(target);
    const base = { target, kind: 'skill' as const, newMode: 0o644, preview: [], ...(previous !== undefined ? { previous } : {}) };
    if (install) {
      const action: FileAction = previous === undefined ? 'created' : previous === bundled ? 'unchanged' : 'updated';
      plans.push({ ...base, action, content: bundled });
    } else if (previous === undefined) {
      plans.push({ ...base, action: 'absent' });
    } else if (previous === bundled) {
      plans.push({ ...base, action: 'removed', remove: true });
    } else {
      plans.push({ ...base, action: 'kept' });
      notes.push(`${target.path} differs from the bundled ${name} skill (edited, or from another version): left in place.`);
    }
  }
  return { plans, notes };
}

/** The plan rewrites an existing file (so it is backed up first). */
const rewrites = (plan: Plan): boolean =>
  !plan.remove && plan.previous !== undefined && plan.content !== undefined && (plan.action === 'updated' || plan.action === 'removed');

async function apply(plans: readonly Plan[], dryRun: boolean, backupDir: string): Promise<FileReport[]> {
  const reports: FileReport[] = [];
  const written: string[] = [];
  // A backup folder that is refused stops the command before anything is written.
  if (!dryRun && plans.some(rewrites)) await prepareBackupDir(backupDir);
  for (const plan of plans) {
    const report: FileReport = { path: plan.target.path, kind: plan.kind, action: plan.action, preview: plan.preview };
    if (!dryRun) {
      try {
        if (plan.remove) {
          await removeFileAndEmptyDir(plan.target);
          written.push(plan.target.path);
        } else if ((plan.action === 'created' || plan.action === 'updated' || plan.action === 'removed') && plan.content !== undefined) {
          const { backup } = await writeTarget(plan.target, plan.content, plan.previous, plan.newMode, backupDir);
          written.push(plan.target.path);
          if (backup) report.backup = backup;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const all = [...written, ...(err instanceof InstallError ? err.written : [])];
        throw new InstallError(written.length ? `${message} (already changed: ${written.join(', ')})` : message, all);
      }
    } else if (rewrites(plan)) {
      report.backup = backupDir;
    }
    reports.push(report);
  }
  return reports;
}

async function plan(opts: InstallOptions, install: boolean): Promise<InstallReport> {
  const { client, scope } = clientAndScope(opts);
  const roots = await allowedRoots([opts.env.home, opts.env.cwd]);
  const config = await planConfig(client, scope, opts, roots, install);
  const skills = await planSkills(client, scope, opts, roots, install);
  const dryRun = opts.dryRun ?? false;
  const files = await apply([config, ...skills.plans], dryRun, backupDirOf(opts.env.home));
  const changed = files.some((f) => f.action === 'created' || f.action === 'updated' || f.action === 'removed');
  const configChanged = config.action === 'created' || config.action === 'updated';
  const notes = [
    ...(install && configChanged && scope === 'project'
      ? [`${config.target.path} now holds absolute paths on this machine (node and this apollo-run checkout): do not commit it; other machines need their own install (--scope user keeps it out of the project).`]
      : []),
    ...skills.notes,
    ...(install && changed ? client.notes(scope) : []),
  ];
  return { client: client.id, clientName: client.name, scope, dryRun, files, notes };
}

/** Adds (or updates) the apollo server in the client's config. */
export function installMcpServer(opts: InstallOptions): Promise<InstallReport> {
  return plan(opts, true);
}

/** Removes the apollo server from the client's config; other servers and keys stay. */
export function uninstallMcpServer(opts: InstallOptions): Promise<InstallReport> {
  return plan(opts, false);
}
