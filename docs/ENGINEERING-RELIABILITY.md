# Engineering reliability audit

## What a session checks

The [YunusPi Constitution v1](../core/coding-agent/src/core/owner-rule.js) travels with the system prompt in both cores. It includes role duties, authority limits and the essential checks even with custom instructions or working notes disabled. The cores restore a missing block and replace stale or duplicate marked copies. Project rules and user corrections still govern the work within granted permissions.

The [delivery rulebook](../agent/skills/delivery-review/SKILL.md) gives examples, exceptions and acceptance checks. Search for ENG1 when changing code or project docs, UI1–UI4 for interfaces and TXT1–TXT3 for reader copy and exports. At startup the check gate compares the installed guide with the installation receipt. If a local copy differs, the packaged reference can supply the guide in memory without changing local files. If neither copy matches, the core checks remain available and the interface reports the missing examples.

An explicit request such as “Create README.md” prompts a destination check for a nonempty root file. A missing file triggers a follow-up in ordinary sessions and prevents automatic goal completion. This check cannot establish the accuracy of the instructions. Try the documented command. For short edits, the gate also flags possible drafting notes, dates styled as controls and mouse-only actions. For small JavaScript modules, the gate compares conditional returns in named functions and asks once about duplicated rules, including in a code-only answer. When the user explicitly requests only the contents of a JavaScript file, a fenced reply also prompts one correction. This cannot retract text that has already streamed. Inspect each candidate in context. A removable filter can legitimately look interactive. Session entries named `delivery-review-v1` identify the source or the checks requested. A request for review is never a passing result.

Use `tool_search` to check which local references are available. The read-only `yunusnotes` and `yuncomponents` adapters need their respective launchers. They complement `yuncontext`, `yunwiki`, `yunpowers` and the `skills` interface to YunSkills. Use public search terms, open the relevant item and check its advice against the task. Respect offline constraints. Retrieved examples grant no permission to write or publish.

An explicit “Work offline.” or “Stay offline.” on the current branch blocks web research tools, keeps owner-note and component searches local and limits `http_request` to loopback. Stored results remain readable. “Go online.” lifts this restriction. The launcher’s `--offline` switch suppresses startup network operations. Neither feature provides OS network isolation. Check delegated work, browser navigation and shell commands separately.

## Applying parallel work

Both the preview and the apply step of `worktree.integrate` skip unfinished, failed, rejected and stopped tasks, even when selected by number. The report identifies the skipped task and its status. Inspect its worktree before deciding whether to recover partial changes. Check the parent diff and run the affected tests after integration.

## Recovering an attached browser

After a submission times out, reconnect to the same browser, list tabs and inspect the receipt or saved record before retrying. Select the destination by its current tab ID. Tab order, a familiar label and the foreground window alone cannot identify the record. A navigation invalidates old element references.

For a browser attached over CDP, YunusPi leaves the browser’s focus settings alone. On a transport interruption it can retain a tab with an uncertain action until you check the destination. A subsequent request acknowledges the previous reply. An ordinary close cleans up tabs the session created. A fresh attachment treats surviving tabs as pre-existing. An isolated browser ends with its helper, so check the destination in a new session if necessary.

## Engineering checks

| Reproduced deficiency | Resulting behavior and evidence |
| --- | --- |
| Fixture strings, comments and regular expressions manufactured import edges. The two graph owners also disagreed on resolution. | One lexical import/resolution owner serves both graphs. Cold discovery and runtime graph regressions exclude phantom dependencies and agree on observed module targets. Unsupported JSX/syntax and discovery limits stay explicit; incomplete scans cannot label modules orphaned or packages unused. |
| CommonJS/CTS/Svelte sources were absent from persistent discovery, `.mjs`/`.cjs` imports did not reach their typed source, and Python `from . import sibling` reached only the initializer. | Module variants, typed counterparts, script blocks, Python aliases and sibling/package imports are observed. Type-only imports remain in impact discovery and are excluded from runtime cycles. Structure retains its collector's full import scope beyond discovery's 128-import budget. |
| A declaration package such as `@types/express` hid the missing runtime package. | Dependency drift reports the undeclared runtime import. This remains an advisory source finding, not authority to install anything. |
| Research profiling read whole metadata files before slicing to 64 KiB, followed metadata symlinks, and hid depth gaps. | Regular-file descriptor reads stop at 64 KiB, special files and symlink leaves are excluded, directory entries are bounded, and depth/unreadable traversal gaps mark the result partial. A 2 GiB sparse README returns its useful prefix without reading the whole file. |
| A notification transaction's lock could be taken from a still-live writer after an age threshold. | Reclamation requires a positively dead PID and moves the exact owner token. Live, malformed and ownerless state times out without deleting ownership. Tests exercise an exited OS process, live ownership and replacement-release safety. |
| Cancelled or invalid skill-discovery attempts poisoned the request fingerprint. | Only a current, validated completion is cached. Valid empty answers avoid further inference; cancelled/unavailable/invalid attempts may retry on the next human input, with one attempt per input and unchanged cancellation/opt-out boundaries. |
| Quoted AND arguments were split as commands; dot-prefixed subdirectories were rejected; an outside symlink directory could bind a project receipt. | Shared check segmentation respects quoting, containment uses the existing path primitive, and existing directory targets are canonicalized. Different symlink targets receive different keys. Missing future build directories remain compatible with explicit plans. |

## Validation and scope

The affected subsystem regression passed 297 tests with no failures or skips, covering code-quality/audit, native syntax, graph workers and warm reuse, model competence, adaptive execution, skill discovery, project-test/quality evidence, coordination and task pipelines. The final graph subset passed 15 tests after additional empty-import, value-named-`type`, JSX and large-module boundaries. Packaging, core-independence, hook/workflow and skill checks passed 35 tests with no failures or skips. The extension-loader syntax check passed over 2,364 tracked source files; new files are also checked explicitly before commit.

The new deterministic discovery fixture observes zero reparses on its unchanged warm scan. Cache tests observe one successful discovery call followed by zero new calls for identical valid empty advice; invalid attempts do not gain this reuse. No universal latency or cost improvement is claimed.

Source graph corrections increment the parser schema so previously cached relationships are re-observed once. Lexical scans do not implement every framework resolver or parser. Advanced aliases, computed imports and code beyond a reported syntax boundary still require source/parser investigation. Exit-zero receipts prove observed execution, not test coverage or correctness. Skills remain optional guidance and no change removes user controls, observers, subagents, model-provider integrations or required verification.

The final publisher checks the combined commit, generated inventories, public scanner, the exported distribution tree, full regression/CI and the guarded state-preserving installation. Focused owner receipts are reused; unchanged whole suites are not run in parallel by every chat. Exact GitHub/local parity and private state preservation are independent acceptance checks.

## Checking an update

Both `yunuspi update --source` and `yunuspi update --latest` run the verifier from the installed tree. If verification fails or cannot start, the command returns a nonzero status. The new files may already be installed. Inspect the reported target and the previous backup before retrying or rolling back.
