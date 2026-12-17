---
name: surface
description: "The outline command surface: the socket protocol, discovery env, sandbox PATH and confinement, and the server's root set."
category: architecture
keep_updated: true
---

# Command surface

`outline` is a shell command. The engine lives in the extension process (`src/tools/code/index.ts` `registerOutline`
starts it on `session_start`, closes it on `session_shutdown`); `bin/outline` (a POSIX `sh` wrapper) execs
`bin/outline.mjs`, a dependency-free client that opens the socket, writes one JSON line, and prints the answer. Keep
the client free of repo imports: it starts inside a sandboxed shell, where only `node` is guaranteed.

## Invariants

- **One listener per process, in the state root.** `<state>/run/outline-<pid>.sock`, mode 0600, advertised as
  `PI_CODER_OUTLINE_SOCKET`. The state root is already mounted into both sandbox backends, and a read-only bind
  mount is enough to `connect()` (verified), so no loopback port, no network namespace, and no posture change —
  which is why a read-only child with `--network=none` can still search semantically.
- **One request per connection, versioned.** `endpoint.ts` owns both shapes: `{v, action, cwd, path, paths, query,
  detail, limit, offset, kind, within, timing}` in, `{ok, text, details}` or `{ok, error}` out. `paths` carries
  repeatable targets (protocol 2); a single target stays in `path` so stale callers keep their spelling. A version mismatch names
  itself instead of failing to parse. The server caps the request at 64 KiB, times out an idle client, and answers
  with the engine's own `# …` failure text (`actions.ts` `failureText`).
- **The CLI accepts `--flag=value` and repeatable paths.** `bin/outline.mjs` parses both option spellings; `digest`
  and `flow` take several positional paths, and query actions repeat `--path`. `--detail=files` is digest-only and
  explicit; `show` still takes signatures/full.
- **The server confines the working directory.** A request's `cwd` must be inside `serverRoots`: the serving
  session's cwd, the roots `read`/`grep`/`find` honour (`codeReadRoots`: memory + `files.readRoots`), and
  `PI_CODER_WORKSPACES_DIR` (an isolated child's checkout). It is one listener for the whole process, so a child
  session's commands reach the parent's engine; the accepted set is that process-wide union, not the child's own
  subset.
- **The server never prompts.** `createSemanticSearch` is built from stored consent; with none it answers lexically
  and appends the `/outline on` hint. A modal owned by a command would block the shell waiting on it, and the
  decision belongs to a turn.
- **Discovery is the environment, not the cwd.** `startOutlineServer` sets `PI_CODER_OUTLINE_SOCKET` and
  `PI_CODER_BIN_DIR` (this checkout's `bin/`), and prepends that directory to the process `PATH` for host commands.
  Both are in `DEFAULT_ENV_KEYS` for bubblewrap, and cross into the container by the `PI_*` rule. The container's
  `PATH` comes from the image, so `dispatch.mjs` joins `PI_CODER_BIN_DIR` to it; a host `PATH` is deliberately not
  passed. With no env var, the client falls back to the lone `outline-*.sock` in `<state>/run`, and errors when
  there are none or several.
- **The sandbox allows the command; the engine gates the reads.** The registry entry is one line
  (`positionals: "ignore"`): every operand is data, so no flag or subcommand has to be modeled, and `outline`,
  `outline --help`, an unknown flag, and a quoted `**` pattern all classify. What the extractor still classifies is
  the shell around the argv — a redirect target, a substitution, a piped `tee`, a chained segment — which is the
  part a permissive operand mode must not weaken. Reads are confined by `serverRoots` + `CodeSource`, so an
  escaping path is answered in the engine's own words rather than blocked by the sandbox. Do not add a mutating
  subcommand: the registry entry would allow it.

## Tests and manual checks

`test/tools/code/server.test.ts` drives the real `bin/outline.mjs` against a real server, asynchronously — a
`spawnSync` would block the event loop the server answers on and deadlock until the spawn timeout. `hints.test.ts`
pins the continuation form, `test/modules/sandbox/outline-spec.test.ts` the confinement, `test/modules/sandbox/env.test.ts`
and `container/dispatch.test.ts` the env and `PATH` joins. The suite cannot start a sandbox: after changing the env or
`PATH` plumbing, run `outline digest src` from a `bash` call under bwrap and under the container backend, and once as
a `scout`, which is the `--network=none` case.