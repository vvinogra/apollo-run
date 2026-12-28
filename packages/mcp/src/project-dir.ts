import { stat } from 'node:fs/promises';
import path from 'node:path';
import { findWorkspace, type Workspace } from '@apollo-run/spec';
import { ToolError } from './errors.js';

/** What a tool that needs the project says until the agent has named it. */
export const NO_PROJECT = 'no project is set: call set_workspace with the absolute path of the project you are working in, then call this again';

/**
 * Where the server looks for the apollo workspace. Normally that is the directory it was started in
 * (or `--workspace`), for good. A client that starts the server somewhere else (a plugin that
 * carries the server: its own folder) starts it with `--choose-workspace`: then there is no
 * project until the agent names one with `set_workspace`, and the start directory is never searched.
 */
export class ProjectDir {
  readonly #start: string;
  readonly #home: string;
  /** Whether the agent names the project (`set_workspace` is exposed). */
  readonly choosable: boolean;
  #chosen: string | undefined;

  constructor(start: string, home: string, choosable = false) {
    this.#start = start;
    this.#home = home;
    this.choosable = choosable;
  }

  /** The directory the search starts from. Throws `refused` while the agent has not named the project. */
  get dir(): string {
    if (this.#chosen !== undefined) return this.#chosen;
    if (this.choosable) throw new ToolError('refused', NO_PROJECT);
    return this.#start;
  }

  /** The apollo workspace at or above `dir`. */
  async workspace(): Promise<Workspace> {
    return findWorkspace(this.dir, { home: this.#home });
  }

  /**
   * Look for the workspace from `dir` from now on. `busy` is asked once the path is known to be good
   * and right before the change; it throws when something still uses the project set before.
   */
  async choose(dir: string, busy: () => void): Promise<void> {
    if (!path.isAbsolute(dir)) throw new ToolError('invalid', `path must be absolute, got "${dir}"`);
    const resolved = path.resolve(dir);
    const isDir = await stat(resolved).then((s) => s.isDirectory(), () => false);
    if (!isDir) throw new ToolError('not_found', `${resolved} is not a directory`);
    if (resolved === this.#chosen) return;
    busy();
    this.#chosen = resolved;
  }
}
