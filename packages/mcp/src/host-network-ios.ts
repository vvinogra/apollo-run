/**
 * Network capture on iOS for a host session (`acquire_device { captureNetwork }`), only with the
 * user's `ios-network-capture` opt-in. An iOS device has no proxy the driver can set, so the
 * capture reaches the traffic another way (docs/ios-network-capture.md):
 *
 * - a simulator: its apps are processes of this Mac, so mitmdump's local capture mode intercepts
 *   them, after mitmproxy's CA is added to that simulator's keychain (`xcrun simctl keychain
 *   add-root-cert`). mitmproxy's `local:<spec>` matches every process whose executable PATH
 *   contains the spec (a substring, not the name: mitmproxy_rs InterceptConf / the macOS
 *   redirector), so the spec is `<Bundle>.app/<CFBundleExecutable>`, which only the app's own
 *   executable path holds (on any simulator that runs it), and survives relaunches and reinstalls,
 *   unlike a PID;
 * - a real iPhone: mitmdump listens on every interface (0.0.0.0) with proxy authentication (user
 *   `apollo`, a random password per session, shown once in networkSetup and masked in every other
 *   result), serving only the first address that authenticates; the result tells the user how to
 *   set the iPhone's Wi-Fi proxy and trust the certificate. Nothing on the device changes by
 *   itself, so release only stops mitmdump; the user removes the proxy.
 *
 * Both use one mitmproxy directory kept across sessions (default `~/.mitmproxy`, mitmproxy's own),
 * so the CA a device trusts once stays the one mitmdump signs with.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as net from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { defaultRunner, readIosAppMetadata, Simctl, type DeviceInfo, type Runner } from '@apollo-run/devices';
import { allocateLoopbackPort } from '@apollo-run/network';
import { PROXY_USER } from './host-network.js';

/** The setup guide, relative to the repository root. */
export const IOS_CAPTURE_GUIDE = 'docs/ios-network-capture.md';
/** Why captureNetwork on iOS was refused without the opt-in. */
export const IOS_CAPTURE_OPT_IN =
  `captureNetwork on iOS needs the user's opt-in, ios-network-capture in the allow: list of the user-level config ` +
  `(setup for simulators and real iPhones: ${IOS_CAPTURE_GUIDE})`;
/** The real-device proxy port tried first: the same every session, so the iPhone's proxy setting can stay. */
export const DEFAULT_IOS_PROXY_PORT = 8080;

export interface IosNetworkOptions {
  /** The mitmproxy directory whose CA devices trust (default `~/.mitmproxy`). */
  confdir?: string;
  /** Runs `xcrun simctl` (tests: a fake). */
  run?: Runner;
  /** This Mac's LAN IPv4 address (default: from its network interfaces). */
  lanAddress?: () => string | undefined;
  /** The real-device proxy port (default DEFAULT_IOS_PROXY_PORT, or a free one when it is taken). */
  port?: number;
  /** This Mac's own addresses, which the real-device proxy refuses as servers (default: every interface's). */
  ownAddresses?: () => string[];
}

/** How the device's traffic reaches the capture, for the acquire result. */
export interface NetworkSetup {
  /** `simulator`: local capture, nothing to do; `wifi-proxy`: the user sets the iPhone's Wi-Fi proxy. */
  mode: 'simulator' | 'wifi-proxy';
  /** The proxy address and port to type on the iPhone (wifi-proxy), else null. */
  proxyHost: string | null;
  proxyPort: number | null;
  /** The proxy's Authentication user and password (wifi-proxy; the password is new each session), else null. */
  proxyUser: string | null;
  proxyPassword: string | null;
  /** What to do (wifi-proxy) or what was done (simulator), in order. */
  steps: string[];
  /** What to undo after the session. */
  undo: string[];
  /** The setup guide. */
  guide: string;
}

/** What HostNetworkCapture needs to capture an iOS device. */
export interface IosCapturePlan {
  confdir: string;
  listenHost: '127.0.0.1' | '0.0.0.0';
  port: number;
  extraArgs: string[];
  setup: NetworkSetup;
  /** A LAN proxy: the credentials mitmdump requires (an htpasswd file in the capture's directory). */
  proxyAuth?: { user: string; password: string };
  /**
   * A LAN proxy: this Mac's own addresses. The proxy refuses servers at them and at loopback or
   * unspecified addresses, so the iPhone (or a page it loads) never reaches this Mac's services.
   */
  ownAddresses?: string[];
  /** Run once mitmdump made the CA (the simulator's keychain); rejects with a reason. */
  prepare(caCertPath: string, signal: AbortSignal): Promise<void>;
  /** Added to a failure to start, when it may be the reason. */
  failureHint: string;
}

/** A spec mitmproxy's local mode reads as one process pattern (commas separate patterns, `!` negates). */
const PROCESS_SPEC = /^[^,!\s][^,]{0,254}$/;

const NETWORK_EXTENSION_HINT =
  'local capture needs macOS to allow the Mitmproxy Redirector network extension: the first time, macOS asks for it ' +
  '(System Settings > General > Login Items & Extensions > Network Extensions); allow it, then acquire_device again';

/** The plan for `device` (an iOS simulator or real device) and the session's app. Rejects with a reason. */
export async function planIosCapture(
  device: Pick<DeviceInfo, 'id' | 'kind'>,
  app: { bundleId: string | undefined; appFile: string | undefined },
  opts: IosNetworkOptions,
  signal: AbortSignal,
): Promise<IosCapturePlan> {
  const confdir = opts.confdir ?? path.join(homedir(), '.mitmproxy');
  const run = opts.run ?? defaultRunner;
  if (device.kind === 'simulator') {
    if (app.bundleId === undefined) throw new Error('captureNetwork on an iOS simulator captures the session app\'s process: this session has no app');
    const { executable, spec } = await simulatorExecutable(run, device.id, app.bundleId, app.appFile, signal);
    const port = await allocateLoopbackPort();
    return {
      confdir,
      listenHost: '127.0.0.1',
      port,
      // regular mode only gives the readiness line and port check; local mode is the capture.
      extraArgs: ['--mode', 'regular', '--mode', `local:${spec}`],
      setup: {
        mode: 'simulator',
        proxyHost: null,
        proxyPort: null,
        proxyUser: null,
        proxyPassword: null,
        steps: [
          `mitmproxy's CA (${path.join(confdir, 'mitmproxy-ca-cert.pem')}) was added to the simulator's keychain`,
          `mitmdump captures the traffic of processes whose executable path contains ${spec} (the app's ${executable}, on any simulator running it; local capture mode); nothing to set on the simulator`,
          'no requests listed? macOS may be waiting for you to allow the Mitmproxy Redirector network extension (System Settings > General > Login Items & Extensions > Network Extensions), or the app pins its certificates',
        ],
        undo: [`to remove the CA from the simulator: xcrun simctl keychain ${device.id} reset (removes every certificate added to it)`],
        guide: IOS_CAPTURE_GUIDE,
      },
      prepare: async (caCertPath, sig) => {
        const r = await new Simctl(run).run(['keychain', device.id, 'add-root-cert', caCertPath], { signal: sig, timeoutMs: 30_000 });
        if (r.code !== 0) throw new Error(`adding mitmproxy's CA to the simulator's keychain failed (xcrun simctl keychain, code ${r.code}): ${(r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 300) ?? ''}`);
      },
      failureHint: NETWORK_EXTENSION_HINT,
    };
  }
  const host = (opts.lanAddress ?? lanIPv4)();
  if (!host) throw new Error('captureNetwork on a real iPhone needs this Mac on a local network (no LAN IPv4 address found): connect the Mac and the iPhone to the same Wi-Fi');
  const preferred = opts.port ?? DEFAULT_IOS_PROXY_PORT;
  const port = (await portFree(preferred)) ? preferred : await allocateAnyPort();
  const password = randomBytes(12).toString('base64url');
  return {
    confdir,
    listenHost: '0.0.0.0',
    port,
    extraArgs: [],
    proxyAuth: { user: PROXY_USER, password },
    ownAddresses: (opts.ownAddresses ?? ownAddresses)(),
    setup: {
      mode: 'wifi-proxy',
      proxyHost: host,
      proxyPort: port,
      proxyUser: PROXY_USER,
      proxyPassword: password,
      steps: [
        `On the iPhone (on the same Wi-Fi as this Mac): Settings > Wi-Fi > (i) next to the network > Configure Proxy > Manual: Server ${host}, Port ${port}, Authentication on, Username ${PROXY_USER}, Password ${password}; Save (the password is new each session)`,
        `Once per Mac: open http://mitm.it in Safari on the iPhone (if Safari asks for the proxy's credentials: ${PROXY_USER} and the password above), tap the Apple / iOS certificate and Allow the profile download`,
        'Settings > General > VPN & Device Management > mitmproxy > Install (enter the passcode, Install again)',
        'Settings > General > About > Certificate Trust Settings > turn on full trust for mitmproxy > Continue',
        'Use the app: its requests are captured from then on. Apps that pin their certificates fail their requests while the proxy is set. ' +
          'The proxy refuses connections to this Mac itself (loopback and its own addresses)',
      ],
      undo: [
        'After the session: Settings > Wi-Fi > (i) > Configure Proxy > Off (the iPhone has no network through this Mac once mitmdump stops)',
        'To stop trusting mitmproxy: Settings > General > VPN & Device Management > mitmproxy > Remove Profile',
      ],
      guide: IOS_CAPTURE_GUIDE,
    },
    prepare: async () => undefined,
    failureHint: `port ${port} on this Mac must accept connections from the local network (allow mitmdump in the macOS firewall if it asks)`,
  };
}

/**
 * CFBundleExecutable of the session app (from the simulator's installed copy, else from the env's
 * app_file) and the local-mode spec for it: `<Bundle>.app/<executable>`, or `.app/<executable>`
 * when the bundle's directory name is not known (an .ipa app_file).
 */
async function simulatorExecutable(run: Runner, udid: string, bundleId: string, appFile: string | undefined, signal: AbortSignal): Promise<{ executable: string; spec: string }> {
  const candidates: string[] = [];
  const r = await new Simctl(run).run(['get_app_container', udid, bundleId, 'app'], { signal, timeoutMs: 15_000 }).catch(() => undefined);
  const installed = r && r.code === 0 ? r.stdout.trim() : '';
  if (installed) candidates.push(installed);
  if (appFile && existsSync(appFile)) candidates.push(appFile);
  for (const file of candidates) {
    let exe: string | undefined;
    try {
      exe = readIosAppMetadata(file).executable;
    } catch {
      continue;
    }
    if (exe === undefined || exe.includes('/')) continue;
    const bundle = path.basename(file);
    const spec = `${bundle.endsWith('.app') ? bundle : '.app'}/${exe}`;
    if (PROCESS_SPEC.test(spec)) return { executable: exe, spec };
  }
  throw new Error(
    `captureNetwork on an iOS simulator needs the session app's process name (CFBundleExecutable): ${bundleId} is not installed on ${udid} ` +
      'and the env has no app_file for ios to read it from; install the app on the simulator, then acquire_device again',
  );
}

/** This Mac's LAN IPv4 address: Wi-Fi (en0) first, then any other external, non-link-local one. */
export function lanIPv4(): string | undefined {
  const all = networkInterfaces();
  const names = Object.keys(all).sort((a, b) => (a === 'en0' ? -1 : b === 'en0' ? 1 : 0));
  for (const name of names) {
    if (/^(utun|bridge|vmnet|docker|veth|awdl|llw|lo)/.test(name)) continue;
    for (const a of all[name] ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
  }
  return undefined;
}

/** Every address of this Mac's network interfaces (loopback included), without a zone id. */
export function ownAddresses(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) out.add(a.address.split('%')[0] ?? a.address);
  }
  return [...out];
}

/**
 * Nothing listens on `port`: it can be bound on every address, and nothing answers on
 * 127.0.0.1:`port` (on macOS another process may hold 127.0.0.1:`port` while 0.0.0.0:`port` still binds).
 */
export async function portFree(port: number): Promise<boolean> {
  const bound = await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '0.0.0.0', () => server.close(() => resolve(true)));
  });
  return bound && !(await loopbackAnswers(port));
}

/** A TCP connection to 127.0.0.1:`port` succeeds within 500 ms. */
function loopbackAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** A free port on every address, from the kernel. */
function allocateAnyPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('could not allocate a port'))));
    });
  });
}
