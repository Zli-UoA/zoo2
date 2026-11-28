import { createRequire } from 'node:module';

// TypeScript 7 exposes its node predicates through unstable/ast, and parses
// text only through the native sync API with an in-memory filesystem. Loading
// stays lazy: select-tests.yaml runs the selection scripts without installing
// frontend dependencies.
export const requireFrontend = createRequire(new URL('../../frontend/package.json', import.meta.url));
// The GitHub Bot jobs install only apps/github-bot's dependencies, so callers
// that run there pass this instead. The module is resolved from the package
// that actually has the parser installed.
export const requireBot = createRequire(new URL('../../apps/github-bot/package.json', import.meta.url));

const parsers = new Map();
function loadParser(requireFrom) {
  if (parsers.has(requireFrom)) return parsers.get(requireFrom);
  const ts = requireFrom('typescript/unstable/ast');
  const { API } = requireFrom('typescript/unstable/sync');
  const { createVirtualFileSystem } = requireFrom('typescript/unstable/fs');
  const fs = createVirtualFileSystem({});
  const api = new API({ cwd: '/', fs });
  const cache = new Map();
  let id = 0;
  let openFile;
  const parser = {
    parse(fileName, source) {
      // The file name is part of the key because the extension decides whether
      // the official parser reads the source as TS, TSX or JS.
      const key = `${fileName}\u0000${source}`;
      if (cache.has(key)) return cache.get(key);
      const file = `/ts7-parser/${++id}/${fileName}`;
      fs.writeFile(file, source);
      // Open files persist across snapshots until closed, so close the previous
      // one while opening the new file to keep only one file open at a time.
      const snapshot = api.updateSnapshot({
        openFiles: [file],
        ...(openFile ? { closeFiles: [openFile] } : {}),
      });
      openFile = file;
      // The AST and diagnostics are plain in-memory objects; the snapshot is
      // released as soon as they are extracted so its project state is not kept.
      let result;
      try {
        const project = snapshot.getDefaultProjectForFile(file);
        result = {
          ast: project.program.getSourceFile(file),
          parseDiagnostics: project.program.getSyntacticDiagnostics(file),
          ts,
        };
      } finally {
        snapshot.dispose();
      }
      cache.set(key, result);
      return result;
    },
    close() {
      api.close();
      cache.clear();
      parsers.delete(requireFrom);
    },
  };
  parsers.set(requireFrom, parser);
  return parser;
}

export function parseSource(fileName, source, { requireFrom = requireFrontend } = {}) {
  return loadParser(requireFrom).parse(fileName, source);
}

// One native process per selection; the entry point calls this once when the
// selection is complete.
export function closeSourceParser() {
  for (const parser of [...parsers.values()]) parser.close();
}
