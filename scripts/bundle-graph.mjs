// What a bundle loads before its entry runs, read from esbuild's metafile. scripts/pack-npm.mjs uses
// it to keep the start of `apollo-run` free of third-party packages: `--version`, `--help` and a usage
// error then cost one Node start, not the load of every dependency.
import { isBuiltin } from 'node:module';

const isStatic = (imp) => imp.kind !== 'dynamic-import';

/** Breadth-first over the static imports from `start`. Returns each node reached, mapped to the node that reached it first. */
function reach(graph, start) {
  const parents = new Map([[start, undefined]]);
  const queue = [start];
  for (const at of queue) {
    for (const imp of graph[at]?.imports ?? []) {
      if (!isStatic(imp) || imp.external || parents.has(imp.path)) continue;
      parents.set(imp.path, at);
      queue.push(imp.path);
    }
  }
  return parents;
}

function chain(parents, to) {
  const out = [];
  for (let at = to; at !== undefined; at = parents.get(at)) out.unshift(at);
  return out;
}

/**
 * The third-party imports that `entry` (a key of `metafile.outputs`) reaches through static imports:
 * its own, and those of every chunk it imports statically. A dynamic `import()` is not followed: that
 * is how a command loads what only it needs. Node's own modules do not count.
 *
 * One finding per import: `spec` is the import, `chunks` the output files from the entry to the one
 * that imports it, and `modules` the source modules from the entry's source to the one that imports
 * it (the shortest such chain; empty if the metafile has none).
 */
export function eagerExternals(metafile, entry) {
  const output = metafile.outputs[entry];
  if (!output) throw new Error(`the metafile has no output ${entry}`);
  const chunks = reach(metafile.outputs, entry);
  const modules = output.entryPoint ? reach(metafile.inputs, output.entryPoint) : new Map();
  const findings = new Map();
  for (const chunk of chunks.keys()) {
    for (const imp of metafile.outputs[chunk].imports) {
      if (!isStatic(imp) || !imp.external || isBuiltin(imp.path) || findings.has(imp.path)) continue;
      const importer = [...modules.keys()].find((m) => metafile.inputs[m].imports.some((i) => isStatic(i) && i.external && i.path === imp.path));
      findings.set(imp.path, { spec: imp.path, chunks: chain(chunks, chunk), modules: importer ? chain(modules, importer) : [] });
    }
  }
  return [...findings.values()];
}

/** A finding of `eagerExternals` as lines of text: the import, then the chain of modules and the chain of files that load it. */
export function describeEager(finding) {
  const lines = [`  ${finding.spec}`];
  if (finding.modules.length) lines.push(`    source: ${[...finding.modules, finding.spec].join(' -> ')}`);
  lines.push(`    bundle: ${[...finding.chunks, finding.spec].join(' -> ')}`);
  return lines.join('\n');
}
