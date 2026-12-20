/**
 * Crash symbolication for a host session (`get_app_logs`, and any other surface that returns crashes):
 * an Android R8 / ProGuard `mapping.txt` retraces obfuscated stack frames and exception class names
 * (pure TypeScript, below), an iOS dSYM symbolicates the app's frames with `xcrun atos` on macOS.
 *
 * Where the symbols come from, first match wins: `install_app`'s `symbols` (inside the workspace);
 * after install_app installed a build other than the env's `app_file`, only symbols next to that
 * build (the env's `symbols:` belong to the env's build); else the env's `symbols:` for the
 * device's platform, else next to the env's `app_file`. "Next to" is: Android `mapping.txt` in the
 * same directory or Gradle's `build/outputs/mapping/<variant>/mapping.txt` for an APK under
 * `build/outputs/apk/<variant>/`; iOS `<App>.app.dSYM` next to the `.app` or `.ipa`.
 *
 * A mapping file is streamed once per set of crashes and only the classes those crashes name are
 * kept (plus the source file names of classes inlined into them), in a small module-level LRU keyed
 * by path, size and mtime; at most MAX_MAPPING_BYTES is read. Frames that cannot be mapped are left
 * as they are. Without symbols a crash is returned as captured with a note naming the env
 * `symbols:` key. Each install_app is remembered with the log offset it finished at, so a crash is
 * mapped with the symbols of the build that was installed when it was logged (a crash of an
 * earlier build is never mapped with a later build's symbols). Rebuilds overwrite symbols at the
 * same paths, so each install also records its symbols files' size and mtime: a crash whose
 * symbols changed since its build was installed gets a note instead of a wrong mapping, and so does
 * a crash older than the oldest install still remembered (MAX_INSTALLS). Notes never show host
 * paths outside the workspace and are masked like the text.
 */
import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { run, type RunOptions, type RunResult } from '@apollo-run/security';
import { assertRealWithin, isWithin, type LoadedEnv } from '@apollo-run/spec';
import type { Platform } from '@apollo-run/devices';
import type { Crash } from './host-logs.js';

/** The largest mapping.txt read; a larger one is not used (the crash gets a note). */
export const MAX_MAPPING_BYTES = 200 * 1024 * 1024;
/** Time limit of one atos call. */
export const ATOS_TIMEOUT_MS = 30_000;
/** Addresses one atos call symbolicates (one call per load address); later frames are left as captured. */
export const MAX_ATOS_ADDRESSES = 200;
/** Parsed (partial) mappings kept across calls and sessions. */
const MAPPING_CACHE_SIZE = 4;
/** Names looked up in one mapping read; a crash set naming more keeps the first ones. */
const MAX_WANTED_NAMES = 20_000;

// ---------------------------------------------------------------------------------------------
// Android: mapping.txt
// ---------------------------------------------------------------------------------------------

/** R8's rewriteFrame: when the frame throws one of `throws`, drop `removeInner` inner frames. */
export interface RewriteRule {
  throws: string[];
  removeInner: number;
}

/** One member line of a class: `[a:b:]type name(args)[:c[:d]] -> obf`, and its R8 metadata. */
export interface MappedMember {
  /** The original name; qualified (`com.x.Util.check`) when it was inlined from another class. */
  name: string;
  /** The original argument list (tells overloads apart). */
  args: string;
  /** Position of the line among the class's members (an inline chain is consecutive). */
  seq: number;
  /** Obfuscated (residual) line range; undefined when the line gives none. */
  obfStart?: number;
  obfEnd?: number;
  /** Original line range; undefined when the line gives none. */
  origStart?: number;
  origEnd?: number;
  /** R8 `com.android.tools.r8.synthesized`: the compiler made it; its frames are dropped. */
  synthesized?: boolean;
  /** R8 `com.android.tools.r8.outline`: an outlined code body; its frames are dropped. */
  outline?: boolean;
  /** R8 `com.android.tools.r8.outlineCallsite`: outline position -> this method's residual line. */
  outlineCallsite?: Map<number, number>;
  /** R8 `com.android.tools.r8.rewriteFrame`. */
  rewrite?: RewriteRule[];
}

export interface MappedClass {
  original: string;
  /** The original source file name (R8's `sourceFile` metadata), when the mapping gives it. */
  sourceFile?: string;
  /** R8 `com.android.tools.r8.synthesized` on the class (a lambda or other synthetic class). */
  synthesized?: boolean;
  /** Methods by obfuscated name, in file order. */
  methods: Map<string, MappedMember[]>;
}

export interface Mapping {
  /** By obfuscated class name. */
  classes: Map<string, MappedClass>;
  /** Original class name -> its source file (for frames inlined from another class). */
  sourceFiles: Map<string, string>;
}

const CLASS_LINE = /^([^\s#][^\s]*) -> ([^\s]+):$/;
// `    1:3:void pay(int):20:22 -> a`, `    void b() -> b`, `    int total -> a` (a field: no parentheses).
const MEMBER_LINE = /^\s+(?:(\d+):(\d+):)?(?:[^\s]+)\s+([^\s(]+)\(([^)]*)\)(?::(\d+)(?::(\d+))?)?\s+->\s+([^\s]+)$/;
const META_LINE = /^\s*#\s*(\{.*\})\s*$/;
const R8 = 'com.android.tools.r8.';

/**
 * A copy of `s` that does not keep the string it was cut from alive (V8 keeps a sliced string's
 * parent: a regex group of a line would keep the line, and the line its read chunk).
 */
const own = (s: string): string => (` ${s}`).slice(1);

/** `throws(Lcom/x/Y;)` -> `com.x.Y`. */
const thrownClass = (c: unknown): string | undefined => (typeof c === 'string' ? /^throws\(L([^;]+);\)$/.exec(c)?.[1]?.replace(/\//g, '.') : undefined);

/**
 * A mapping being built line by line (parseMapping, or loadMapping's stream). With `only`, just
 * the classes whose obfuscated names are in it are kept (with the source files of classes inlined
 * into them); the rest of the file is skipped without parsing its members.
 */
export class MappingBuilder {
  readonly mapping: Mapping = { classes: new Map(), sourceFiles: new Map() };
  readonly #only: ReadonlySet<string> | undefined;
  /** The class being read, when kept. */
  #current: MappedClass | undefined;
  /** The original name of the class being read (kept or not), for its sourceFile metadata. */
  #currentOriginal: string | undefined;
  #lastMember: MappedMember | undefined;
  #seq = 0;

  constructor(only?: ReadonlySet<string>) {
    this.#only = only;
  }

  line(line: string): void {
    if (line.length === 0) return;
    const first = line[0];
    if (first !== ' ' && first !== '\t' && first !== '#') {
      const c = CLASS_LINE.exec(line);
      if (!c) return;
      const original = own(c[1]!);
      this.#currentOriginal = original;
      this.#lastMember = undefined;
      this.#seq = 0;
      this.#current = undefined;
      if (this.#only && !this.#only.has(c[2]!)) return;
      this.#current = { original, methods: new Map() };
      this.mapping.classes.set(own(c[2]!), this.#current);
      return;
    }
    if (line.includes('#')) {
      this.#meta(line);
      return;
    }
    const cls = this.#current;
    if (!cls) return;
    const m = MEMBER_LINE.exec(line);
    if (!m) {
      this.#lastMember = undefined;
      return;
    }
    const num = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));
    const member: MappedMember = { name: own(m[3]!), args: own(m[4]!), seq: this.#seq++ };
    if (m[1] !== undefined) {
      member.obfStart = num(m[1]);
      member.obfEnd = num(m[2]);
    }
    if (m[5] !== undefined) {
      member.origStart = num(m[5]);
      member.origEnd = num(m[6]) ?? member.origStart;
    }
    this.#lastMember = member;
    const obf = m[7]!;
    const list = cls.methods.get(obf);
    if (list) list.push(member);
    else cls.methods.set(own(obf), [member]);
  }

  /** A `# {...}` metadata line: about the member above it, else about the class. */
  #meta(line: string): void {
    if (this.#currentOriginal === undefined || !line.includes('"id"')) return;
    const kept = this.#current !== undefined;
    // Classes not kept only need their source file name.
    if (!kept && !line.includes('sourceFile')) return;
    const s = META_LINE.exec(line);
    if (!s) return;
    let meta: { id?: unknown; fileName?: unknown; positions?: unknown; conditions?: unknown; actions?: unknown };
    try {
      meta = JSON.parse(s[1]!) as typeof meta;
    } catch {
      return; // Not JSON: ignored.
    }
    const id = typeof meta.id === 'string' ? meta.id : '';
    if (id === 'sourceFile') {
      if (typeof meta.fileName !== 'string' || this.#lastMember) return;
      const fileName = own(meta.fileName);
      if (this.#current) this.#current.sourceFile = fileName;
      this.mapping.sourceFiles.set(this.#currentOriginal, fileName);
      return;
    }
    if (!kept) return;
    const target = this.#lastMember;
    if (id === `${R8}synthesized`) {
      if (target) target.synthesized = true;
      else this.#current!.synthesized = true;
    } else if (id === `${R8}outline` && target) {
      target.outline = true;
    } else if (id === `${R8}outlineCallsite` && target && meta.positions && typeof meta.positions === 'object') {
      const positions = new Map<number, number>();
      for (const [k, v] of Object.entries(meta.positions as Record<string, unknown>)) {
        if (/^\d+$/.test(k) && typeof v === 'number' && Number.isInteger(v)) positions.set(Number(k), v);
      }
      target.outlineCallsite = positions;
    } else if (id === `${R8}rewriteFrame` && target && Array.isArray(meta.conditions) && Array.isArray(meta.actions)) {
      const throws = meta.conditions.map(thrownClass);
      const removes = meta.actions.map((a) => (typeof a === 'string' ? /^removeInnerFrames\((\d+)\)$/.exec(a)?.[1] : undefined));
      const removeInner = removes.reduce((n, r) => n + Number(r ?? 0), 0);
      // Only rules this code understands fully: every condition a throws(), every action removeInnerFrames.
      if (throws.length > 0 && throws.every((t) => t !== undefined) && removes.every((r) => r !== undefined) && removeInner > 0) {
        (target.rewrite ??= []).push({ throws: throws.map((t) => own(t!)), removeInner });
      }
    }
  }

  /** The mapping; with `only`, source files are kept for the classes inlined into kept ones. */
  finish(): Mapping {
    if (this.#only) {
      const needed = new Set<string>();
      for (const cls of this.mapping.classes.values()) {
        needed.add(cls.original);
        for (const members of cls.methods.values()) {
          for (const m of members) {
            const dot = m.name.lastIndexOf('.');
            if (dot > 0) needed.add(m.name.slice(0, dot));
          }
        }
      }
      for (const name of [...this.mapping.sourceFiles.keys()]) if (!needed.has(name)) this.mapping.sourceFiles.delete(name);
    }
    return this.mapping;
  }
}

/** Parse a mapping.txt's text (all classes, or those in `only`). */
export function parseMapping(text: string, only?: ReadonlySet<string>): Mapping {
  const b = new MappingBuilder(only);
  for (const line of text.split(/\r?\n/)) b.line(line);
  return b.finish();
}

/** Stream and parse a mapping file (the classes in `only`, else all), refused over `maxBytes`. */
export async function loadMapping(file: string, signal?: AbortSignal, maxBytes = MAX_MAPPING_BYTES, only?: ReadonlySet<string>): Promise<Mapping> {
  const st = await stat(file);
  if (!st.isFile()) throw new Error('it is not a file');
  if (st.size > maxBytes) throw new Error(`it is ${Math.round(st.size / 1024 / 1024)} MB, over the ${Math.round(maxBytes / 1024 / 1024)} MB read for a mapping`);
  const b = new MappingBuilder(only);
  const stream = createReadStream(file, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) b.line(line);
  } finally {
    lines.close();
    stream.destroy();
  }
  signal?.throwIfAborted();
  return b.finish();
}

const simpleName = (cls: string): string => cls.slice(cls.lastIndexOf('.') + 1);
/** ReTrace's guess for a class whose source file the mapping does not name: its outer class's simple name. */
const guessedFile = (cls: string): string => {
  // `-$$Lambda$Checkout$1` (desugared lambdas, nest accessors) is named after `Checkout`.
  const simple = simpleName(cls).replace(/^-\$\$(?:Lambda|Nest)\$/, '');
  return `${simple.split('$')[0] || simple}.java`;
};

/** The original line of `member` for obfuscated line `line`. */
function originalLine(member: Pick<MappedMember, 'obfStart' | 'obfEnd' | 'origStart' | 'origEnd'>, line: number | undefined): number | undefined {
  if (member.origStart === undefined) return line;
  if (line === undefined || member.obfStart === undefined || member.origEnd === undefined) return member.origStart;
  // A range mapped to a range of the same length is mapped line by line; else every line is the first.
  if (member.origEnd - member.origStart === member.obfEnd! - member.obfStart) return member.origStart + (line - member.obfStart);
  return member.origStart;
}

export interface RetracedFrame {
  className: string;
  method: string;
  file: string;
  line: number | undefined;
}

export interface RetraceFrameOptions {
  /** The line of an outline frame just above (dropped): the callsite's line comes from its positions. */
  outlineLine?: number;
  /** The exception this frame is the top frame of (obfuscated name, and original when known), for rewriteFrame. */
  thrown?: readonly string[];
}

interface FrameResult {
  frames: RetracedFrame[];
  /** The frame is in an outlined body: dropped, and the next frame is its callsite. */
  outline: boolean;
}

const holds = (m: MappedMember, line: number): boolean => m.obfStart !== undefined && m.obfStart <= line && line <= m.obfEnd!;

/** Same original name, different argument lists: overloads that share a residual range (not an inline chain). */
const isOverloadSet = (group: readonly MappedMember[]): boolean =>
  group.length > 1 && group.every((m) => m.name === group[0]!.name) && new Set(group.map((m) => m.args)).size === group.length;

function retraceFrameInfo(mapping: Mapping, obfClass: string, obfMethod: string, line: number | undefined, file: string, opts: RetraceFrameOptions = {}): FrameResult | undefined {
  const cls = mapping.classes.get(obfClass);
  if (!cls) return undefined;
  const fileOf = (className: string): string =>
    (className === cls.original ? cls.sourceFile : mapping.sourceFiles.get(className)) ??
    (file && file !== 'SourceFile' && file !== 'Unknown Source' && className === cls.original ? file : guessedFile(className));
  const frame = (m: Pick<MappedMember, 'name' | 'obfStart' | 'obfEnd' | 'origStart' | 'origEnd'>, l: number | undefined): RetracedFrame => {
    const dot = m.name.lastIndexOf('.');
    const className = dot > 0 ? m.name.slice(0, dot) : cls.original;
    return { className, method: dot > 0 ? m.name.slice(dot + 1) : m.name, file: fileOf(className), line: originalLine(m, l) };
  };
  const members = cls.methods.get(obfMethod);
  if (members?.some((m) => m.outline)) return { frames: [], outline: true };
  if (cls.synthesized) return { frames: [], outline: false };
  if (!members || members.length === 0) {
    // The class is known but not this method (not renamed): the class's name only.
    return { frames: [{ className: cls.original, method: obfMethod, file: fileOf(cls.original), line }], outline: false };
  }
  if (line !== undefined) {
    const at = line;
    const callsite = members.find((m) => holds(m, at) && m.outlineCallsite);
    if (callsite) {
      // The frame called an outline: its line is the outline position's, when the outline frame above gives it.
      const mapped = opts.outlineLine === undefined ? undefined : callsite.outlineCallsite!.get(opts.outlineLine);
      line = mapped;
    }
  }
  if (line !== undefined) {
    const at = line;
    const start = members.findIndex((m) => holds(m, at));
    if (start >= 0) {
      // The consecutive member lines with the same range: an inline chain, innermost first.
      const first = members[start]!;
      const group = [first];
      for (let i = start + 1; i < members.length; i++) {
        const m = members[i]!;
        if (m.seq !== group[group.length - 1]!.seq + 1 || m.obfStart !== first.obfStart || m.obfEnd !== first.obfEnd) break;
        group.push(m);
      }
      if (isOverloadSet(group)) {
        // Overloads sharing a residual range: one frame, with a line only when they agree.
        const lines = new Set(group.map((m) => originalLine(m, line)));
        const f = frame(first, line);
        return { frames: [{ ...f, line: lines.size === 1 ? f.line : undefined }], outline: false };
      }
      let chain = group;
      const thrown = opts.thrown;
      if (thrown && thrown.length > 0) {
        let remove = 0;
        for (const m of group) for (const r of m.rewrite ?? []) if (r.throws.some((t) => thrown.includes(t))) remove = Math.max(remove, r.removeInner);
        if (remove > 0 && remove < chain.length) chain = chain.slice(remove);
      }
      return { frames: chain.filter((m) => !m.synthesized).map((m) => frame(m, line)), outline: false };
    }
  }
  // No range holds the line (or no line): the method when every candidate is one original name.
  const real = members.filter((m) => !m.synthesized);
  if (real.length === 0) return { frames: [], outline: false };
  const names = [...new Set(real.map((m) => m.name))];
  if (names.length === 1) {
    const unranged = real.filter((m) => m.obfStart === undefined);
    return { frames: [frame(unranged[0] ?? { name: names[0]! }, unranged[0] ? line : undefined)], outline: false };
  }
  const f = frame({ name: names[0]! }, undefined);
  return { frames: [{ ...f, method: names.map((n) => simpleName(n)).join('|'), line: undefined }], outline: false };
}

/**
 * The original frames of one obfuscated frame (more than one when methods were inlined into it,
 * innermost first; none when the frame is compiler-made and dropped), or undefined when the
 * mapping does not know its class.
 */
export function retraceFrame(mapping: Mapping, obfClass: string, obfMethod: string, line: number | undefined, file: string, opts?: RetraceFrameOptions): RetracedFrame[] | undefined {
  return retraceFrameInfo(mapping, obfClass, obfMethod, line, file, opts)?.frames;
}

// `at a.b.c.d(SourceFile:12)`; the file part may be `Unknown Source`, `Native Method` or empty.
// Class names may hold `-` (`-$$Lambda$`, `-$$Nest$`); a bare class (`-repackageclasses ''`) is `at a.b(...)`.
const FRAME = /\bat ((?:[\w$-]+\.)+)([\w$<>-]+)\(([^():]*)(?::(\d+))?\)/;
// A dotted name ending at `: ` or the line end (an exception class: `Caused by: a.b.c: msg`).
const CLASS_NAME = /(?<![\w$.-])((?:[A-Za-z_$-][\w$-]*\.)+[A-Za-z_$-][\w$-]*)(?=: |:$|$)/g;
// A bare (undotted) exception class only where it cannot be message text: after `Caused by: ` or `Suppressed: `.
const BARE_CAUSE = /((?:^|\s)(?:Caused by|Suppressed): )([A-Za-z_$-][\w$-]*)(?=: |:$|$)/g;
// A method in a NullPointerException message: `'void a.b.c.a(int)'`, `'a.b a.b.c.a()'`.
const QUOTED_METHOD = /'([\w$.-]+(?:\[\])*) ((?:[\w$-]+\.)*[\w$-]+)\.([\w$<>-]+)\(([^()']*)\)'/g;

/** Retrace a type name (`a.b.c[]`, or a primitive) when the mapping knows it. */
function retraceType(mapping: Mapping, type: string): string {
  const at = type.indexOf('[');
  const base = at >= 0 ? type.slice(0, at) : type;
  const cls = mapping.classes.get(base);
  return cls ? cls.original + type.slice(base.length) : type;
}

/**
 * Retrace a crash's text with `mapping`: every `at cls.method(File:line)` frame the mapping knows
 * becomes its original frames (inlined ones on their own lines, with the same line prefix;
 * compiler-made and outline frames dropped), obfuscated exception class names are replaced, and
 * so are methods named in NullPointerException messages. Returns the text and whether anything
 * changed.
 */
export function retraceText(text: string, mapping: Mapping): { text: string; changed: boolean } {
  let changed = false;
  const out: string[] = [];
  /** The exception of the latest header line, until its first frame (rewriteFrame). */
  let thrown: string[] | undefined;
  /** The line of an outline frame just dropped (its callsite is the next frame). */
  let outlineLine: number | undefined;
  for (const line of text.split('\n')) {
    const m = FRAME.exec(line);
    if (m) {
      const [whole, clsDot, method, file, ln] = m as unknown as [string, string, string, string, string | undefined];
      const lineNo = ln === undefined ? undefined : Number(ln);
      const r = retraceFrameInfo(mapping, clsDot.slice(0, -1), method, lineNo, file, {
        ...(outlineLine !== undefined ? { outlineLine } : {}),
        ...(thrown ? { thrown } : {}),
      });
      thrown = undefined;
      outlineLine = undefined;
      if (!r) {
        out.push(line);
        continue;
      }
      changed = true;
      if (r.outline) {
        outlineLine = lineNo;
        continue;
      }
      const show = (f: RetracedFrame): string => `at ${f.className}.${f.method}(${f.file}${f.line !== undefined ? `:${f.line}` : ''})`;
      const prefix = line.slice(0, m.index);
      const suffix = line.slice(m.index + whole.length);
      r.frames.forEach((f, i) => out.push(prefix + show(f) + (i === 0 ? suffix : '')));
      continue;
    }
    outlineLine = undefined;
    let mapped = line.replace(QUOTED_METHOD, (whole, type: string, cls: string, method: string, args: string) => {
      const c = mapping.classes.get(cls);
      if (!c) return whole;
      changed = true;
      const names = [...new Set((c.methods.get(method) ?? []).filter((x) => !x.synthesized).map((x) => x.name))];
      const name = names.length === 1 && !names[0]!.includes('.') ? names[0]! : method;
      const argList = args.length === 0 ? '' : args.split(',').map((a) => retraceType(mapping, a.trim())).join(', ');
      return `'${retraceType(mapping, type)} ${c.original}.${name}(${argList})'`;
    });
    const header: string[] = [];
    mapped = mapped.replace(BARE_CAUSE, (whole, lead: string, name: string) => {
      header.push(name);
      const cls = mapping.classes.get(name);
      if (!cls) return whole;
      changed = true;
      header.push(cls.original);
      return lead + cls.original;
    });
    mapped = mapped.replace(CLASS_NAME, (name: string) => {
      header.push(name);
      const cls = mapping.classes.get(name);
      if (!cls) return name;
      changed = true;
      header.push(cls.original);
      return cls.original;
    });
    if (header.length > 0) thrown = header;
    out.push(mapped);
  }
  return { text: out.join('\n'), changed };
}

/**
 * The names a mapping lookup may need for `text`: every dotted token and each of its dotted
 * prefixes (a frame's class is its token less the method).
 */
export function crashClassNames(texts: readonly string[], max = MAX_WANTED_NAMES): Set<string> {
  const names = new Set<string>();
  for (const text of texts) {
    for (const [token] of text.matchAll(/[A-Za-z_$-][\w$-]*(?:\.[\w$-]+)*/g)) {
      let at = -1;
      do {
        at = token.indexOf('.', at + 1);
        names.add(at < 0 ? token : token.slice(0, at));
        if (names.size >= max) return names;
      } while (at >= 0);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------------------------
// iOS: atos
// ---------------------------------------------------------------------------------------------

/** One stack frame of an iOS crash or exception backtrace. */
export interface IosFrame {
  /** Index of the line in the text. */
  line: number;
  binary: string;
  address: bigint;
  loadAddress: bigint;
  /** Where the symbol part starts and ends in the line (replaced by atos's answer). */
  symbolStart: number;
  symbolEnd: number;
}

// `3   Shop   0x0000000102f4a1b0 0x102f40000 + 41392` (crash report) or
// `3   Shop   0x0000000102f4a1b0 Shop + 41392` / `main + 52` (exception backtrace).
const IOS_FRAME = /^(?:.*?\s)?\d{1,4}\s+(?<bin>\S+(?: \S+){0,3}?)\s+(?<addr>0x[0-9a-fA-F]{1,16})\s+(?<sym>0x[0-9a-fA-F]{1,16}|\S.{0,500}?) \+ (?<off>\d{1,12})\s*$/d;
// A crash report's Binary Images line: `0x102f40000 - 0x102f7ffff Shop arm64  <uuid> /path/Shop`.
const BINARY_IMAGE = /^\s*(0x[0-9a-fA-F]{1,16})\s*-\s*0x[0-9a-fA-F]{1,16}\s+\+?(\S+)\s/;

/**
 * The frames of `binary` in `text` (a crash report's or exception's backtrace). A frame whose
 * symbol is a function name (not the load address or the binary's name) gets the image's load
 * address from the Binary Images list, else from the binary's other frames when they agree on one.
 */
export function parseIosFrames(text: string, binary: string): IosFrame[] {
  const frames: IosFrame[] = [];
  const pending: Omit<IosFrame, 'loadAddress'>[] = [];
  const loads = new Set<bigint>();
  let imageLoad: bigint | undefined;
  text.split('\n').forEach((line, i) => {
    if (!line.includes(binary) || line.length > 2000) return;
    const image = BINARY_IMAGE.exec(line);
    if (image && image[2] === binary) {
      imageLoad ??= BigInt(image[1]!);
      return;
    }
    const m = IOS_FRAME.exec(line);
    if (!m?.groups || !m.indices?.groups || m.groups.bin !== binary) return;
    const address = BigInt(m.groups.addr!);
    const offset = BigInt(m.groups.off!);
    const sym = m.groups.sym!;
    const base = { line: i, binary, address, symbolStart: m.indices.groups.sym![0], symbolEnd: line.length };
    // `0xLOAD + offset` gives the load address; `binary + offset` too; `function + offset` does not.
    if (sym.startsWith('0x')) frames.push({ ...base, loadAddress: BigInt(sym) });
    else if (sym === binary) frames.push({ ...base, loadAddress: address - offset });
    else return void pending.push(base);
    loads.add(frames[frames.length - 1]!.loadAddress);
  });
  const load = imageLoad ?? (loads.size === 1 ? [...loads][0] : undefined);
  if (load !== undefined) for (const p of pending) if (p.address >= load) frames.push({ ...p, loadAddress: load });
  return frames.sort((a, b) => a.line - b.line);
}

const hex = (n: bigint): string => `0x${n.toString(16)}`;

/** The atos argument array for `addresses` of one image loaded at `loadAddress`. */
export function atosArgs(dwarf: string, arch: string, loadAddress: bigint, addresses: readonly bigint[]): string[] {
  return ['atos', '-o', dwarf, '-arch', arch, '-l', hex(loadAddress), ...addresses.map(hex)];
}

export type Spawner = (file: string, args: readonly string[], opts: RunOptions) => Promise<RunResult>;

export interface IosSymbolicateOptions {
  dsym: string;
  /** atos's -arch; default from the crash's Code Type, else the dSYM's architectures (iosArch). */
  arch?: string;
  /** The device kind (simulator or not): breaks the tie for a dSYM with both arm64 and x86_64. */
  kind?: string;
  signal: AbortSignal;
  spawn?: Spawner;
  /** The host OS (process.platform); atos runs only on darwin. */
  hostPlatform?: NodeJS.Platform;
}

/** The binary inside a dSYM: `<dSYM>/Contents/Resources/DWARF/<binary>` (the first one). */
export async function dsymBinary(dsym: string): Promise<{ name: string; file: string }> {
  const dir = path.join(dsym, 'Contents', 'Resources', 'DWARF');
  const names = (await readdir(dir)).filter((n) => !n.startsWith('.')).sort();
  if (names.length === 0) throw new Error('its Contents/Resources/DWARF holds no binary');
  return { name: names[0]!, file: path.join(dir, names[0]!) };
}

/**
 * atos's -arch. A crash report's `Code Type:` wins (ARM-64, X86-64). Else the dSYM's own
 * architectures (`lipo -archs`): the only one, or for a simulator with both arm64 and x86_64 the
 * host's real CPU (`hostArm64`: not process.arch, which is x64 under Rosetta), else arm64.
 */
export function iosArch(text: string, archs: readonly string[] | undefined, kind?: string, hostArm64?: boolean): string {
  const code = /^Code Type:\s*([A-Za-z0-9-]+)/m.exec(text)?.[1]?.toUpperCase();
  const fromCode = code?.startsWith('ARM-64') ? 'arm64' : code?.startsWith('X86-64') ? 'x86_64' : undefined;
  if (fromCode) return fromCode === 'arm64' && archs && !archs.includes('arm64') && archs.includes('arm64e') ? 'arm64e' : fromCode;
  if (!archs || archs.length === 0) return 'arm64';
  if (archs.length === 1) return archs[0]!;
  if (kind === 'simulator' && archs.includes('x86_64') && archs.includes('arm64') && hostArm64 === false) return 'x86_64';
  return archs.includes('arm64') ? 'arm64' : archs[0]!;
}

/** The architectures of a Mach-O file (`xcrun lipo -archs`), undefined when lipo fails. */
async function machoArchs(file: string, spawn: Spawner, signal: AbortSignal): Promise<string[] | undefined> {
  const r = await spawn('xcrun', ['lipo', '-archs', file], { signal, timeoutMs: ATOS_TIMEOUT_MS, maxOutputBytes: 4096 });
  if (r.code !== 0 || r.timedOut) return undefined;
  const archs = r.stdout.trim().split(/\s+/).filter((a) => /^[\w-]+$/.test(a));
  return archs.length > 0 ? archs : undefined;
}

/** Whether the Mac has an Apple CPU (true under Rosetta too), undefined when sysctl does not say. */
async function hostIsArm64(spawn: Spawner, signal: AbortSignal): Promise<boolean | undefined> {
  const r = await spawn('sysctl', ['-n', 'hw.optional.arm64'], { signal, timeoutMs: 5_000, maxOutputBytes: 256 }).catch(() => undefined);
  if (!r || r.timedOut) return undefined;
  if (r.code !== 0) return false; // An Intel Mac has no such key.
  return r.stdout.trim() === '1';
}

// What this parser does not read: an .ips JSON report, and an exception's bare address list.
const IPS_JSON = /^\s*\{"(?:app_name|bug_type|timestamp)"|"usedImages"\s*:|"threads"\s*:\s*\[/m;
const ADDRESS_LIST = /Last Exception Backtrace:\s*\n?\s*\(\s*0x[0-9a-fA-F]+/;
const UNPARSED_NOTE = '.ips JSON reports and "Last Exception Backtrace: (0x...)" address lists are not parsed; those frames are as captured';

/**
 * Symbolicate the frames of the dSYM's binary in `text` with atos (one call per load address).
 * Lines atos cannot symbolicate (it echoes the address) are left as they are; a failed atos call
 * leaves its frames as captured and says why in the note (the other calls' frames are kept).
 */
export async function symbolicateIos(text: string, opts: IosSymbolicateOptions): Promise<{ text: string; changed: boolean; note?: string }> {
  if ((opts.hostPlatform ?? process.platform) !== 'darwin') return { text, changed: false, note: 'iOS frames are symbolicated with atos, which needs macOS (Xcode); the trace is as captured' };
  const binary = await dsymBinary(opts.dsym);
  const notes: string[] = [];
  if (IPS_JSON.test(text) || ADDRESS_LIST.test(text)) notes.push(UNPARSED_NOTE);
  const frames = parseIosFrames(text, binary.name);
  const noted = (): string | undefined => (notes.length > 0 ? notes.join('; ') : undefined);
  if (frames.length === 0) {
    const note = noted();
    return { text, changed: false, ...(note ? { note } : {}) };
  }
  const spawn = opts.spawn ?? run;
  let arch = opts.arch;
  if (arch === undefined) {
    const archs = /^Code Type:/m.test(text) ? undefined : await machoArchs(binary.file, spawn, opts.signal);
    const arm = opts.kind === 'simulator' && archs && archs.length > 1 ? await hostIsArm64(spawn, opts.signal) : undefined;
    arch = iosArch(text, archs, opts.kind, arm);
  }
  const lines = text.split('\n');
  const byLoad = new Map<bigint, IosFrame[]>();
  for (const f of frames) byLoad.set(f.loadAddress, [...(byLoad.get(f.loadAddress) ?? []), f]);
  let changed = false;
  let dropped = 0;
  for (const [load, group] of byLoad) {
    const part = group.slice(0, MAX_ATOS_ADDRESSES);
    dropped += group.length - part.length;
    const r = await spawn('xcrun', atosArgs(binary.file, arch, load, part.map((f) => f.address)), { signal: opts.signal, timeoutMs: ATOS_TIMEOUT_MS, maxOutputBytes: 1024 * 1024 });
    if (r.timedOut) {
      notes.push(`atos timed out after ${ATOS_TIMEOUT_MS / 1000} s; ${part.length} frame(s) are as captured`);
      continue;
    }
    if (r.code !== 0) {
      notes.push(`atos failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300) || 'no message'}; ${part.length} frame(s) are as captured`);
      continue;
    }
    const answers = r.stdout.split('\n');
    part.forEach((f, i) => {
      const answer = answers[i]?.trim();
      if (!answer || /^0x[0-9a-f]+$/i.test(answer)) return;
      const line = lines[f.line]!;
      lines[f.line] = `${line.slice(0, f.symbolStart)}${answer}`;
      changed = true;
    });
  }
  if (dropped > 0) notes.push(`${dropped} frame(s) over the ${MAX_ATOS_ADDRESSES} symbolicated per image are as captured`);
  const note = noted();
  return { text: changed ? lines.join('\n') : text, changed, ...(note ? { note } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Discovery and the session's symbols
// ---------------------------------------------------------------------------------------------

const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
const real = async (p: string): Promise<string> => realpath(p).catch(() => path.resolve(p));

/** Where symbols for the build `appFile` may be, in order (they may not exist). */
export function symbolCandidates(platform: Platform, appFile: string): string[] {
  const dir = path.dirname(appFile);
  if (platform === 'android') {
    const out = [path.join(dir, 'mapping.txt')];
    const parts = appFile.split(path.sep);
    const at = parts.lastIndexOf('apk');
    if (at >= 2 && parts[at - 1] === 'outputs' && parts[at - 2] === 'build') {
      const variant = parts.slice(at + 1, -1);
      if (variant.length > 0) {
        const base = parts.slice(0, at).join(path.sep) || path.sep;
        const camel = variant.map((v, i) => (i === 0 ? v : v.charAt(0).toUpperCase() + v.slice(1))).join('');
        out.push(path.join(base, 'mapping', camel, 'mapping.txt'));
        if (variant.length > 1) out.push(path.join(base, 'mapping', ...variant, 'mapping.txt'));
      }
    }
    return out;
  }
  const name = path.basename(appFile).replace(/\.(app|ipa)$/i, '');
  return [path.join(dir, `${name}.app.dSYM`)];
}

export interface FoundSymbols {
  file: string;
  /** How results name it (workspace-relative, or `symbols.<platform> of env <name>`). */
  shown: string;
}

/** One install_app of the session. */
interface InstallRecord {
  /** install_app's `symbols`, inside the workspace. */
  given?: FoundSymbols;
  /** The build installed (discovery looks next to it). */
  installed: string;
  /** The session's log file offset when the install finished: later crashes are this build's. */
  logOffset: number;
  /**
   * The identity (identityOf) of every symbols file this build could use, taken at install time,
   * by path (null: there was none). Gradle and Xcode write a rebuild's symbols to the same paths,
   * so a file whose identity changed since belongs to a later build.
   */
  symbolIds: Promise<Map<string, string | null>>;
}

/** What one session knows about its symbols: its install_app calls, oldest first. */
interface SessionSymbolState {
  installs: InstallRecord[];
  /** Installs were dropped past MAX_INSTALLS: a crash before the oldest kept one is of an unknown build. */
  dropped: boolean;
}

/** install_app calls remembered per session; older ones only matter for crashes still in the log. */
export const MAX_INSTALLS = 32;

/** The parts of a host session symbolication reads (HostSession has them). */
export interface SymbolSession {
  readonly env: LoadedEnv | undefined;
  readonly device: { platform: Platform; kind?: string };
}

const states = new WeakMap<SymbolSession, SessionSymbolState>();
const stateOf = (s: SymbolSession): SessionSymbolState => {
  let st = states.get(s);
  if (!st) states.set(s, (st = { installs: [], dropped: false }));
  return st;
};

/**
 * Resolve install_app's `symbols` (relative to the workspace root) to its real path, refused when
 * it is outside the workspace (a symlink included) or does not exist.
 */
export async function resolveGivenSymbols(root: string, rel: string): Promise<FoundSymbols> {
  const resolved = path.resolve(root, rel);
  const what = `symbols "${rel}"`;
  try {
    await assertRealWithin(root, resolved, what);
    const file = await realpath(resolved);
    await assertRealWithin(root, file, what);
    return { file, shown: path.relative(root, resolved) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${what} does not exist`);
    throw err;
  }
}

/**
 * install_app installed `file` (absolute), with `symbols` when given, and finished when the
 * session's log was `logOffset` bytes long: crashes logged after it use these symbols.
 */
export function rememberInstall(session: SymbolSession, file: string, symbols: FoundSymbols | undefined, logOffset = 0): Promise<void> {
  const st = stateOf(session);
  const platform = session.device.platform;
  const env = session.env;
  const envBuild = env?.appFile?.[platform];
  // Every file symbolsOf could pick for this build, as it is now (the stats start at once).
  const paths = new Set<string>([
    ...(symbols ? [symbols.file] : []),
    ...symbolCandidates(platform, file),
    ...(env?.symbols?.[platform] ? [env.symbols[platform]] : []),
    ...(envBuild ? symbolCandidates(platform, envBuild) : []),
  ]);
  const symbolIds = Promise.all([...paths].map(async (p) => [p, await identityOf(p)] as const)).then((pairs) => new Map(pairs));
  st.installs.push({ installed: file, logOffset, symbolIds, ...(symbols ? { given: symbols } : {}) });
  // Older installs matter only for crashes still in the log; a long session keeps the last ones.
  if (st.installs.length > MAX_INSTALLS) {
    st.installs.shift();
    st.dropped = true;
  }
  return symbolIds.then(() => undefined);
}

/**
 * What tells one build's symbols from a rebuild's at the same path: a file's size and mtime; for a
 * directory (a .dSYM bundle), those of the files in its Contents/Resources/DWARF (else its own
 * mtime). Null when there is no such file.
 */
async function identityOf(p: string): Promise<string | null> {
  const s = await stat(p).catch(() => undefined);
  if (!s) return null;
  if (!s.isDirectory()) return `${s.size}:${s.mtimeMs}`;
  const dwarf = path.join(p, 'Contents', 'Resources', 'DWARF');
  const names = await readdir(dwarf).catch(() => undefined);
  if (!names) return `dir:${s.mtimeMs}`;
  const parts = await Promise.all(names.sort().map(async (n) => {
    const f = await stat(path.join(dwarf, n)).catch(() => undefined);
    return f ? `${n}:${f.size}:${f.mtimeMs}` : `${n}:-`;
  }));
  return parts.join('|');
}

/** `found` for the build `st`, or a note when its symbols file changed after that build was installed. */
async function unchangedSymbols(st: InstallRecord | undefined, found: FoundSymbols | { note: string }): Promise<FoundSymbols | { note: string }> {
  if (st === undefined || 'note' in found) return found;
  const ids = await st.symbolIds;
  if (!ids.has(found.file)) return found;
  if (ids.get(found.file) === (await identityOf(found.file))) return found;
  return {
    note:
      `its symbols were overwritten by a later build (${found.shown} changed after this build was installed), ` +
      'so the trace is as captured: mapping it with another build\'s symbols would name the wrong code; install_app the build again with its symbols',
  };
}

/** The symbols of the session's (latest) build, or why there are none (a note naming the env key). */
export async function findSymbols(session: SymbolSession, root?: string): Promise<FoundSymbols | { note: string }> {
  return symbolsOf(session, stateOf(session).installs.at(-1), root);
}

/** The install a crash logged at `offset` came from: the last one that finished before it (undefined: before any). */
function installOf(installs: readonly InstallRecord[], offset: number | undefined): number {
  if (offset === undefined) return installs.length - 1;
  for (let i = installs.length - 1; i >= 0; i--) if (installs[i]!.logOffset <= offset) return i;
  return -1;
}

/** The symbols of the build `st` installed (undefined: the env's build), or why there are none. */
async function symbolsOf(session: SymbolSession, st: InstallRecord | undefined, root?: string): Promise<FoundSymbols | { note: string }> {
  const platform = session.device.platform;
  if (st?.given) return st.given;
  const env = session.env;
  const shownOf = (file: string, fallback: string): string => (root !== undefined && isWithin(root, file) ? path.relative(root, file) : fallback);
  const what = platform === 'android' ? 'the R8 / ProGuard mapping.txt' : 'the app\'s .app.dSYM';
  const envBuild = env?.appFile?.[platform];
  if (st !== undefined && (envBuild === undefined || (await real(st.installed)) !== (await real(envBuild)))) {
    // Another build than the env's: the env's symbols belong to the env's build and would map it wrongly.
    for (const c of symbolCandidates(platform, st.installed)) {
      if (await exists(c)) return { file: c, shown: shownOf(c, 'the symbols next to the installed build') };
    }
    const build = shownOf(st.installed, 'a build');
    const envNote = env?.symbols?.[platform] ? `; the env's symbols.${platform} belong to its app_file and are not used` : '';
    return {
      note:
        `install_app installed ${build}, not the env's app_file.${platform}, and no symbols were found next to it${envNote}, ` +
        `so the trace is as captured: pass install_app symbols (${what})`,
    };
  }
  const fromEnv = env?.symbols?.[platform];
  if (fromEnv) {
    const shown = shownOf(fromEnv, `symbols.${platform} of env ${env!.name}`);
    if (await exists(fromEnv)) return { file: fromEnv, shown };
    return { note: `the env's symbols.${platform} (${shown}) does not exist; the trace is as captured` };
  }
  if (envBuild) {
    for (const c of symbolCandidates(platform, envBuild)) {
      if (await exists(c)) return { file: c, shown: shownOf(c, `symbols next to app_file.${platform} of env ${env?.name ?? 'none'}`) };
    }
  }
  return {
    note:
      `no symbols for this build, so the trace is as captured: set symbols.${platform} (${what}) in the env file` +
      `${env ? ` (${env.name})` : ''}, put it next to the env's app_file, or pass install_app symbols`,
  };
}

/** A crash as `get_app_logs` returns it, with its symbolication. */
export interface SymbolicatedCrash extends Crash {
  /** Some frame or class name was mapped back to source. */
  symbolicated: boolean;
  /** Why it was not, or not fully (no symbols, unreadable symbols, no macOS for atos, atos failed), else null. */
  note: string | null;
}

export interface SymbolicateOptions {
  signal: AbortSignal;
  /** Masks the mapped text and the notes (the session's scrub): original names come from a workspace file. */
  scrub: (text: string) => string;
  /** The workspace root, for the names notes give files. */
  root?: string;
  /** For iOS: the atos spawner and host OS (tests). */
  spawn?: Spawner;
  hostPlatform?: NodeJS.Platform;
}

/** A (partial) mapping read: shared by every call that waits for it, stopped only when all of them were aborted. */
interface CacheEntry {
  wanted: Set<string>;
  parsed: Promise<Mapping>;
  /** The read's own signal: no single caller's, so one aborted call does not fail the others. */
  controller: AbortController;
  /** Calls waiting for `parsed`. */
  waiting: number;
}

/** Partial mappings by `path:size:mtime`, least recently used first. */
const mappingCache = new Map<string, CacheEntry>();

/** Forget the parsed mappings (tests). */
export function clearMappingCache(): void {
  mappingCache.clear();
}

/** `entry`'s mapping for one call: rejects with `signal`'s reason when it is aborted first; the read stops once no call waits. */
function waitFor(entry: CacheEntry, signal: AbortSignal): Promise<Mapping> {
  signal.throwIfAborted();
  entry.waiting++;
  return new Promise<Mapping>((resolve, reject) => {
    let left = false;
    const leave = (): void => {
      if (left) return;
      left = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiting--;
    };
    const onAbort = (): void => {
      leave();
      if (entry.waiting === 0) entry.controller.abort(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.parsed.then(
      (m) => { leave(); resolve(m); },
      (err: unknown) => { leave(); reject(err); },
    );
  });
}

/** The classes of `file` named in `wanted`, read once and kept while they cover later crashes. */
async function mappingFor(file: string, wanted: Set<string>, signal: AbortSignal): Promise<Mapping> {
  const s = await stat(file);
  const key = `${file}:${s.size}:${s.mtimeMs}`;
  let hit = mappingCache.get(key);
  if (hit) mappingCache.delete(key);
  // A read stopped because every caller was aborted is not reused.
  if (hit?.controller.signal.aborted) hit = undefined;
  if (hit && [...wanted].every((n) => hit.wanted.has(n))) {
    mappingCache.set(key, hit);
    return waitFor(hit, signal);
  }
  // New names: read again for them and the ones already kept (unless that grows too large).
  const union = hit && hit.wanted.size + wanted.size <= MAX_WANTED_NAMES ? new Set([...hit.wanted, ...wanted]) : wanted;
  const controller = new AbortController();
  const entry: CacheEntry = { wanted: union, controller, waiting: 0, parsed: loadMapping(file, controller.signal, MAX_MAPPING_BYTES, union) };
  mappingCache.set(key, entry);
  while (mappingCache.size > MAPPING_CACHE_SIZE) mappingCache.delete(mappingCache.keys().next().value!);
  // A failed read (aborted, unreadable) is not kept: the next call tries again.
  entry.parsed.catch(() => {
    if (mappingCache.get(key) === entry) mappingCache.delete(key);
  });
  return waitFor(entry, signal);
}

/**
 * Map `crashes` back to source with the session's symbols (see the top of this file): each crash
 * with the symbols of the build installed when it was logged (its `offset`; one without an offset
 * is the latest build's). Never rejects for missing or bad symbols: those crashes are returned as
 * captured with a note. Shared by `get_app_logs` and any other tool that returns the session's crashes.
 */
export async function symbolicateCrashes(session: SymbolSession, crashes: readonly Crash[], opts: SymbolicateOptions): Promise<SymbolicatedCrash[]> {
  if (crashes.length === 0) return [];
  const installs = stateOf(session).installs;
  const groups = new Map<number, number[]>();
  crashes.forEach((c, i) => {
    const at = installOf(installs, c.offset);
    groups.set(at, [...(groups.get(at) ?? []), i]);
  });
  const out: SymbolicatedCrash[] = new Array<SymbolicatedCrash>(crashes.length);
  const dropped = stateOf(session).dropped;
  for (const [at, indexes] of groups) {
    const earlier = installs.length > 0 && at < installs.length - 1;
    const record = at >= 0 ? installs[at] : undefined;
    const found = at < 0 && dropped
      ? {
          note:
            `this crash was logged before the oldest install_app this session still tracks (only the last ${MAX_INSTALLS} are kept), ` +
            'so its build and symbols are unknown and the trace is as captured',
        }
      : await unchangedSymbols(record, await symbolsOf(session, record, opts.root));
    const prefix = earlier ? `this crash was logged before the latest install_app, by an earlier build: ` : '';
    const mapped = await symbolicateGroup(session, 'note' in found ? { note: prefix + found.note } : found, indexes.map((i) => crashes[i]!), opts);
    indexes.forEach((i, k) => { out[i] = mapped[k]!; });
  }
  return out;
}

/** symbolicateCrashes for crashes of one build, whose symbols are `found`. */
async function symbolicateGroup(session: SymbolSession, found: FoundSymbols | { note: string }, crashes: readonly Crash[], opts: SymbolicateOptions): Promise<SymbolicatedCrash[]> {
  // Notes name the symbols as `shown` (never the host path) and are masked like the text.
  const clean = (msg: string): string => {
    let out = msg;
    if (!('note' in found)) out = out.split(found.file).join(found.shown);
    if (opts.root !== undefined) out = out.split(opts.root + path.sep).join('');
    return opts.scrub(out);
  };
  const plain = ({ text }: Crash): Crash => ({ text });
  const asCaptured = (note: string | null): SymbolicatedCrash[] => crashes.map((c) => ({ ...plain(c), symbolicated: false, note: note === null ? null : clean(note) }));
  if ('note' in found) return asCaptured(found.note);
  const shown = found.shown;
  if (session.device.platform === 'android') {
    let mapping: Mapping;
    try {
      mapping = await mappingFor(found.file, crashClassNames(crashes.map((c) => c.text)), opts.signal);
    } catch (err) {
      opts.signal.throwIfAborted();
      return asCaptured(`symbols ${shown} not read: ${err instanceof Error ? err.message : String(err)}; the trace is as captured`);
    }
    return crashes.map((c) => {
      const r = retraceText(c.text, mapping);
      return r.changed
        ? { text: opts.scrub(r.text), symbolicated: true, note: null }
        : { ...plain(c), symbolicated: false, note: clean(`no frame of this trace is in ${shown} (a build without R8, or another build's mapping)`) };
    });
  }
  const out: SymbolicatedCrash[] = [];
  for (const c of crashes) {
    try {
      const r = await symbolicateIos(c.text, {
        dsym: found.file,
        signal: opts.signal,
        ...(session.device.kind !== undefined ? { kind: session.device.kind } : {}),
        ...(opts.spawn ? { spawn: opts.spawn } : {}),
        ...(opts.hostPlatform ? { hostPlatform: opts.hostPlatform } : {}),
      });
      out.push(
        r.changed
          ? { text: opts.scrub(r.text), symbolicated: true, note: r.note === undefined ? null : clean(r.note) }
          : { ...plain(c), symbolicated: false, note: clean(r.note ?? `no frame of this trace is the app binary of ${shown}`) },
      );
    } catch (err) {
      opts.signal.throwIfAborted();
      out.push({ ...plain(c), symbolicated: false, note: clean(`symbols ${shown} not used: ${err instanceof Error ? err.message : String(err)}`) });
    }
  }
  return out;
}
