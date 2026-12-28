# dsh-history-lookup

Session-scoped history lookup for [DSH](https://github.com/deepseek-ai/dsh) agents.

## What it does

After context compaction an agent often needs the exact earlier wording, a path, an ID or a number that is no longer in its context window. This plugin registers two tools that let an agent search **its own session's** earlier events by literal text and then read one original event by `seq`. Events that were already compacted out of the context are still searchable.

- Uses only two host reads from `ctx.sessionQuery`: `filterEvents` and `readEvent`.
- Builds no index, imports no `node:sqlite`, and never opens the session store itself.
- The session id always comes from the caller's `exec.agent.session.id`; the tools take no session parameter, so an agent can only look at its own session.
- Off by default: the host is not queried until the flag file says `mode=on`.

Tool descriptions, result text and the prompt section are written in Chinese; parameter names and configuration keys are English.

## Tools

### `history_search`

Literal, case-insensitive, whitespace-lenient substring search over the calling session's earlier events. Matching follows the host's `compileSessionTextFilter` semantics: trim, split on whitespace, regex-escape each part, join with `\s+`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `text` | string | yes | Literal text to find; at most 200 characters after trimming, and not all whitespace |
| `seq_from` | number | no | Only events with `seq` greater than or equal to this value (non-negative integer) |
| `seq_to` | number | no | Only events with `seq` less than or equal to this value (non-negative integer); always clamped to just before the current step |
| `only_compacted` | boolean | no | `true` = only events already compacted out of the context |
| `limit` | number | no | How many hits to list; default 10, upper bound `max_limit` from the flag file (default 30) |

Return value: `{ ok, text, hits }`, rendered as text. `text` holds the total hit count, the newest `limit` hits (newest first) as `seq | time | type | surface | snippet`, a hint for paging older hits with `seq_to`, and a reminder to read an original event with `history_read`. `hits` is the total number of matches.

The search range is always clamped to `lastStepStartSeq - 1`, so a call can never see its own arguments. If the step boundary cannot be determined the call returns an error instead of falling back to the whole session. When the range is empty (`seq_from` above the bound, or the bound below zero) the host is not called and the result reports no hits.

### `history_read`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `seq` | number | yes | Sequence number of the event to read (from `history_search`; non-negative integer) |
| `before` | number | no | How many preceding events to list (type and time only), 0–5 |
| `after` | number | no | How many following events to list (type and time only), 0–5 |

Return value: `{ ok, text }`. `text` is the target event as pretty-printed JSON, followed by the neighbouring events (type and time only).

Both tools return `{ ok: false, text }` with a message when the flag is off, when an argument is invalid, or when the host reports an error.

### Prompt section

The plugin also registers one non-interpolated system-prompt section named `tool:dsh-history-lookup`, ordered right after the host's `TOOL_SESSION_QUERY` section (host order + 1, falling back to 2301).

## Install

The package ships its own bundle patch (`dsh.bundle.patch` → `cordis.patch.yml`), so installing it activates the plugin without editing your profile.

### From source (currently available)

```bash
dsh plugin --profile web add git+https://github.com/dearbld/dsh-history-lookup.git
```

The spec is the GitHub repository address. DSH runs pnpm in the profile directory to fetch the package from git and checks the package's bundle declaration.

### From npm (not yet published)

```bash
dsh plugin --profile web add dsh-history-lookup
```

This package is not on npm yet; use the source install above. The command will work once the package is published to the npm registry.

The steps below are the same for both install forms; the `package.json` dependency of step 1 resolves from the npm registry, so it also only works after publication.

1. Add the dependency to your profile's `package.json` and install it:

   ```json
   { "dependencies": { "dsh-history-lookup": "^0.1.1" } }
   ```

   `dsh plugin --profile <name> add dsh-history-lookup` performs the same install step.

2. Only if you deselect the bundle, mount the plugin in that profile's `cordis.patch.yml`:

   ```yaml
   - insert:
       - id: dsh-history-lookup
         name: dsh-history-lookup
   ```

3. Restart DSH. On start the plugin writes one line to stderr:

   ```
   history-lookup: op=online v=0.1.1 mode=off order=2301
   ```

The package declares `dsh.bundle.patch`, so listing it in `dsh.profile.bundles` is supported and is what an install does by default.

Required host services (`inject`): `tools`, `systemPrompt`, `sessionQuery`, `agents`.

## Configuration

### Flag file: `~/.dsh/flags/history-lookup`

One `key=value` per line, at most 4 KB; blank lines and lines starting with `#` are ignored. The file is stat-ed on every tool call and re-parsed only when its signature (inode, size, mtime) changes, so edits take effect immediately without a restart. A missing, oversized or unreadable file falls back to the defaults.

| Key | Values | Default | Meaning |
|---|---|---|---|
| `mode` | `off`, `on` | `off` | `on` enables both tools |
| `snip` | 20–300 | 80 | Characters of context shown on each side of the hit inside a snippet |
| `max_limit` | 1–50 | 30 | Upper bound for the `limit` argument of `history_search` |

Invalid values, out-of-range numbers, unknown keys and malformed lines fall back to the default for that item and log one warning per key.

```
mode=on
snip=120
max_limit=20
```

When `mode` is not `on`, both tools stay registered and answer that lookup is not enabled, without calling the host. The tool list never changes with the flag, so per-session tool caches are not invalidated.

### Environment variable

`DSH_HISTORY_LOOKUP_OFF=1` disables the whole package: no tools and no prompt section are registered. Only the exact string `1` counts; any other value is treated as unset and logs a warning. Takes effect on restart.

## Safety

- **Read-only.** The plugin calls only `ctx.sessionQuery.filterEvents` and `ctx.sessionQuery.readEvent`; it writes nothing to the session store and creates no files (the flag file is only read).
- **Own session only.** The session id comes from the caller's `exec.agent.session.id`; there is no argument that could point at another session.
- **No index, no database.** No `node:sqlite`, no side-car files, no background jobs.
- **Off by default.** With the flag off the host is never called.
- **No query text in logs.** Log lines go to stderr and record only counts, bounds and timings; the session id is logged as the first 8 hex characters of its SHA-256 digest.

## Logging

```
history-lookup: op=online v=0.1.1 mode=off order=2301
history-lookup: sess=<8 hex> op=search mode=on qlen=<chars> upto=<seq bound> only=<0|1> hits=<n> shown=<n> ms=<ms>
history-lookup: sess=<8 hex> op=read mode=on seq=<seq> chars=<chars> ms=<ms>
```

`err=arg` marks an argument error, `err=bound` a missing step boundary, `err=1` any other failure. With the flag off only `sess`, `op`, `mode` and `ms` are logged.

## Tests

```bash
npm test
# or: node --test test/flag.test.cjs test/plugin.test.cjs
```

The shipped tests are path-independent: they use a fake host context and temporary flag files, and need no installed DSH. `present.cjs` (pure formatting) is covered through the plugin tests; its dedicated test file is not shipped because it hardcoded an absolute local path to the host package.

## Layout

| File | Role |
|---|---|
| `index.cjs` | Plugin entry: registers the two tools and the prompt section |
| `flag.cjs` | Flag file parser and hot-reloading reader |
| `present.cjs` | Pure functions: matching, snippets, result formatting, log lines |

## License

MIT
