# Extension loading at startup

Loading an extension through jiti reads, hashes and compiles its whole import closure on every start. The extension bundle cache replaces that work: each entry is compiled once into one ES module, and later starts import that file natively.

## Where it lives

Bundles are stored in `$PI_CODING_AGENT_DIR/cache/extension-bundles`, which defaults to `~/.pi/agent/cache/extension-bundles`. The folder and its files are private to the user (mode 0700 and 0600); a folder owned by another user is not used. Each entry has one `.mjs` file and one `.json` sidecar. The sidecar records the entry, the yunuspi version, the esbuild version, a digest of the alias map, the build options, the bundle file name and the digest of every input file.

## What a bundle contains

A bundle holds the extension's own TypeScript files and its local library files next to the entry. Every extension keeps its own copy of shared library state, as it does under jiti.

Everything jiti hands to the host stays external and is imported by absolute file URL, so it resolves to the host's own module instance: Node builtins, the aliased packages (`@yunuspi/*`, the `pi-*` and `@earendil-works/*` names, `typebox`), plain JavaScript packages resolved from `node_modules`, and relative `.mjs` files. Plain JavaScript inside an extension's own tree is shared natively rather than bundled.

## When an entry is rebuilt

An entry is rebuilt when any input file under the entry's closure changes content, when the alias map changes, or when the esbuild or yunuspi version changes. A bundle file whose content no longer matches the digest in its name is rebuilt; a bundle that imports but throws in its own top-level code is not rebuilt, it falls back.

Bundles are built at install and update time, after the runtime is in place, and lazily on start for entries that are missing or stale. Building for the whole installed extension set at install time only fills this cache directory.

## When a bundle is not used

A build or load failure for one extension falls back to the jiti path for that extension only, and the start records one health event `extension.bundle.fallback` with the entry and the reason. Other extensions keep their bundles.

- `PI_EXTENSION_BUNDLES=0` turns the cache off; every extension loads through jiti.
- `PI_EXTENSION_BUNDLES=rebuild` ignores existing entries and rebuilds them.

The jiti path keeps its own compilation cache in `$PI_CODING_AGENT_DIR/cache/jiti`.

## Measured

Process start to the first model request in print mode on a busy laptop (load average about 10), 10 interleaved pairs, 53 of 56 extensions bundled:

| | median | range |
| --- | --- | --- |
| cache off (jiti) | 5022 ms | 4323 - 5675 ms |
| cache on | 4037 ms | 3445 - 4932 ms |

Loading the extensions alone takes a median of 1442 ms with the cache and 2574 ms without. Entries that stay on the jiti path: the `pi-lens` entry (plain JavaScript) and `pi-web-access` (computed `import()`).
