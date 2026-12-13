import { readFileSync } from 'node:fs';
import { z } from 'zod';

const PackageJson = z.object({ name: z.string().min(1), version: z.string().min(1) });

/** This package's name and version, the MCP server's `serverInfo`. */
export interface PackageInfo {
  name: string;
  version: string;
}

/** Read once: `../package.json` from both `src/` and `dist/`. */
export const PACKAGE_INFO: PackageInfo = (() => {
  const raw: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { name, version } = PackageJson.parse(raw);
  return { name, version };
})();
