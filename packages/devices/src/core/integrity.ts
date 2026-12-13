/**
 * Checksums for the helper artifacts this package installs on devices (the
 * Android driver APKs, the iOS runner bundle), and the manifest the driver
 * build scripts write next to them (`appolo-checksums.json`, mapping the
 * artifact's file name to its SHA-256). See artemis #119: a helper is only
 * installed with consent and after its checksum matches.
 *
 * A file hashes to its plain SHA-256. A directory (an `.app` bundle) hashes to
 * the SHA-256 of the lines `<sha256 of file>  <relative path>\n` for every
 * regular file, sorted by path (byte order, `/` separators); symlinks are not
 * followed. scripts/build-drivers-*.sh compute exactly this.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { IntegrityError, type InstallPolicy } from '@appolo/security';

export const CHECKSUM_MANIFEST = 'appolo-checksums.json';

async function sha256OfFile(file: string, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) h.update(chunk as Buffer);
  return h.digest('hex');
}

function listFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(root, path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** SHA-256 (hex) of a file, or the tree hash of a directory as described above. */
export async function sha256Artifact(path: string, signal?: AbortSignal): Promise<string> {
  if (!lstatSync(path).isDirectory()) return sha256OfFile(path, signal);
  const files = listFiles(path).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const tree = createHash('sha256');
  for (const rel of files) tree.update(`${await sha256OfFile(join(path, rel), signal)}  ${rel}\n`);
  return tree.digest('hex');
}

/**
 * Expected checksum for an artifact: the explicit value if given, else the
 * entry for its file name in `appolo-checksums.json` next to it. Undefined
 * when nothing is pinned (a dev build without a manifest).
 */
export function expectedChecksum(artifact: string, explicit?: string): string | undefined {
  if (explicit) return explicit.trim().toLowerCase();
  const manifest = join(dirname(artifact), CHECKSUM_MANIFEST);
  if (!existsSync(manifest)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
    const v = parsed[basename(artifact)];
    return typeof v === 'string' ? v.trim().toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export interface HelperInstallOptions {
  /**
   * Explicit consent to install appolo-run's helper on the device
   * (`allowHelperInstall: true` in config or `--allow-helper-install`).
   * Default: `APPOLO_ALLOW_HELPER_INSTALL=1` in the environment.
   */
  consent?: boolean;
  /**
   * Install a helper that has no pinned checksum (a local dev build without
   * `appolo-checksums.json`). Off unless set; default:
   * `APPOLO_ALLOW_UNVERIFIED_HELPERS=1`. A mismatching checksum always fails.
   */
  allowUnverified?: boolean;
}

const truthy = (v: string | undefined): boolean => v === '1' || v === 'true';

export function helperInstallFromEnv(env: NodeJS.ProcessEnv = process.env): Required<HelperInstallOptions> {
  return { consent: truthy(env['APPOLO_ALLOW_HELPER_INSTALL']), allowUnverified: truthy(env['APPOLO_ALLOW_UNVERIFIED_HELPERS']) };
}

/**
 * Install one helper: consent first, then the checksum, then `install`.
 * Files go through InstallPolicy.installVerified; an `.app` directory is
 * checked with the tree hash. Without a pinned checksum the install needs
 * `allowUnverified`.
 */
export async function installHelper(
  policy: InstallPolicy,
  artifact: { packageId: string; file: string; sha256?: string },
  allowUnverified: boolean,
  install: (file: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const sha256 = artifact.sha256 ?? '';
  policy.assertMayInstall({ ...artifact, sha256 });
  if (!sha256) {
    if (!allowUnverified) {
      throw new IntegrityError(`no pinned SHA-256 for ${artifact.file} (${CHECKSUM_MANIFEST} missing): rebuild with scripts/build-drivers-*.sh, pass the checksum, or allow unverified helpers explicitly (APPOLO_ALLOW_UNVERIFIED_HELPERS=1)`);
    }
    await install(artifact.file);
    return;
  }
  if (!lstatSync(artifact.file).isDirectory()) {
    await policy.installVerified({ ...artifact, sha256 }, install, signal);
    return;
  }
  const got = await sha256Artifact(artifact.file, signal);
  if (got !== sha256) throw new IntegrityError(`SHA-256 mismatch for ${artifact.file}: expected ${sha256}, got ${got}`);
  await install(artifact.file);
}
