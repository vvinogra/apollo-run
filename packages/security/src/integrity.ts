/**
 * Helper artifacts (driver APKs, the iOS runner) are installed only after their SHA-256 matches a
 * pinned value, and only apollo-run's own helpers are ever installed or removed.
 *
 * artemis auto-installed a helper APK signed with a committed debug key on
 * every device (#119 asks for a checksum), and its vendored client silently
 * uninstalled Maestro from the device. Here the checksum is pinned, and the policy refuses to
 * install or uninstall any package that is not one of our own helpers.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

export class ConsentRequired extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsentRequired';
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Resolves to the digest when `file` hashes to `expected` (hex); throws IntegrityError otherwise. */
export async function verifySha256(file: string, expected: string, signal?: AbortSignal): Promise<string> {
  const want = String(expected).trim().toLowerCase();
  if (!SHA256_RE.test(want)) throw new IntegrityError(`expected SHA-256 must be 64 hex characters, got ${JSON.stringify(expected)}`);
  const got = await sha256File(file, signal);
  if (got !== want) throw new IntegrityError(`SHA-256 mismatch for ${file}: expected ${want}, got ${got}`);
  return got;
}

export interface HelperArtifact {
  /** Device package id of the helper, e.g. `dev.apollo.driver`. */
  packageId: string;
  /** Path to the artifact on the host. */
  file: string;
  /** Pinned SHA-256 (hex) shipped with the release. */
  sha256: string;
}

export interface InstallPolicyOptions {
  /** Package ids we ship. Only these may ever be uninstalled. */
  ownPackages: readonly string[];
}

export class InstallPolicy {
  private readonly own: ReadonlySet<string>;

  constructor(opts: InstallPolicyOptions) {
    this.own = new Set(opts.ownPackages);
  }

  /** Throws ConsentRequired for anything that is not one of our own helpers. */
  assertMayInstall(artifact: HelperArtifact): void {
    if (!this.own.has(artifact.packageId)) throw new ConsentRequired(`${artifact.packageId} is not an apollo-run helper`);
  }

  /** Only our own helpers may be removed; never another tool (artemis removed Maestro). */
  assertMayUninstall(packageId: string): void {
    if (!this.own.has(packageId)) throw new ConsentRequired(`refusing to uninstall ${packageId}: apollo-run only removes its own helpers`);
  }

  /**
   * Check the package is ours, verify the checksum, then call `install`. The file is
   * hashed right before install; callers should not swap it afterwards.
   */
  async installVerified(artifact: HelperArtifact, install: (file: string) => Promise<void>, signal?: AbortSignal): Promise<void> {
    this.assertMayInstall(artifact);
    await verifySha256(artifact.file, artifact.sha256, signal);
    await install(artifact.file);
  }
}
