# chat-dl

A command-line tool to download and convert AI chat conversations to markdown format. It allows you to save and share conversations from popular AI platforms in a readable, portable format.

## Features

| Feature       | ChatGPT           | Claude | Gemini | Grok                |
| ------------- | ----------------- | ------ | ------ | ------------------- |
| Code Blocks   | ✅                | ✅     | ✅     | ✅                  |
| Web Citations | ✅ (content refs) | ❌     | ❌     | ✅ (tweets, web)    |
| Artifacts     | ❌                | ✅     | ❌     | ❌                  |
| REPL          | ❌                | ✅     | ❌     | ❌                  |
| Reasoning     | ✅ (shared text)  | ❌     | ❌     | ✅ (thinking trace) |
| Enterprise    | ✅                | ❌     | ❌     | ❌                  |

Gemini accepts both the `share.gemini.google` short link and the
`gemini.google.com/share/<id>` link it redirects to.
Local transcripts are supported for Antigravity, Claude Code, Codex CLI, Kiro,
and OpenCode.

## Usage

No installation is required, you can run the CLI directly using `npx`:

```bash
# Output to stdout (default)
npx chat-dl '<url>'

# Save to file
npx chat-dl --output chat.md '<url>'
```

### Commands

Available commands:

- `url2md`: Convert a chat URL or local chat file directly to markdown (default)
- `url2json`: Download chat data from a URL or parse a local chat file as JSON
- `json2md`: Convert JSON to markdown
- `dir2md`: Recursively convert supported local chat files in a directory to markdown
- `opencode2md`: Convert sessions from OpenCode's local SQLite database to markdown

### Examples

```bash
# Basic usage - outputs to console
npx chat-dl https://chatgpt.com/share/feacac46-4201-48c5-9fb6-e3109475c8c8

# Gemini shared conversation
npx chat-dl https://share.gemini.google/3klxEXHcOBOl

# Two-step process with intermediate JSON
npx chat-dl url2json --output chat.json https://x.com/i/grok/share/ntS9ACoPKa2XcPwFnFYT2uUiL
cat chat.json | npx chat-dl json2md --output chat.md

# Convert local Claude Code JSONL transcripts
npx chat-dl dir2md ~/.claude/projects --output ./claude-transcripts

# Convert local Codex CLI JSONL transcripts
npx chat-dl dir2md ~/.codex/sessions --output ./codex-transcripts

# Convert local Kiro IDE session transcripts
npx chat-dl dir2md ~/.kiro/sessions --output ./kiro-transcripts

# Convert local Antigravity session databases
npx chat-dl dir2md ~/.gemini/antigravity/conversations --output ./antigravity-transcripts

# Find sessions by workspace or title
npx chat-dl dir2md ~/.gemini/antigravity/conversations --match my-workspace --output ./antigravity-transcripts

# Convert one Antigravity session (replace <uuid> with the session ID)
npx chat-dl url2md "$HOME/.gemini/antigravity/conversations/<uuid>.db"

# Export every top-level OpenCode session (grouped as <sanitized-full-path>/<YYYY-MM-DD>/<session-id>.md)
npx chat-dl opencode2md --output ./opencode-transcripts

# Same, filtered by update date and a directory/title substring
npx chat-dl opencode2md --since 2026-08-01 --match my-repo --output ./opencode-transcripts

# Export one OpenCode session
npx chat-dl opencode2md ses_... --output chat.md
```

Markdown conversion of JSONL transcripts retains usable conversation around
invalid records and includes warnings when records are omitted or text is
recovered. It fails if no conversation can be recovered. `url2json` validates
JSONL records strictly. Bulk exports continue after individual failures and
return a nonzero exit status if any export fails.

Codex CLI and Claude Code Markdown exports omit inherited fork history when
they can verify it against the source session. In `dir2md`, a fork links to the
source Markdown and jumps to the fork point when the destination anchor is
available. Exports add Claude Code message anchors and Codex turn anchors only
where fork links need them. Export the parent and fork together to generate a
new anchor. A fork can also link to an existing parent export, using the top of
the file if it has no anchor.

Antigravity export supports SQLite conversation files (`.db`). Legacy `.pb`
sessions are skipped by directory export. Bulk exports group sessions by workspace
and creation date, and include subagent summaries in the parent transcript when
the parent is also selected. Markdown includes stored timestamps, model names,
token usage, reasoning, and local attachment references when available. Markdown
keeps usable steps around malformed records and reports warnings.
Supported Gemini models use [Google API rates](https://models.dev/providers/google/)
for cost estimates. Published pricing changes use request dates in UTC.
Antigravity subscription billing is separate.

Use `--skip-tool-outputs` with any Markdown command to omit tool results while
keeping tool calls and their inputs. For example:

```bash
npx chat-dl --skip-tool-outputs --output chat.md '<url>'
```

### Secret detection

Markdown CLI exports scan human messages and tool outputs locally. When a
potential credential is detected, the whole message or output is replaced with
a redaction notice. Assistant messages and tool-call arguments are not scanned.
Detection can miss credentials and can also redact harmless text; review exports
before sharing them. JSON exports from `url2json`, cached source data, and direct
library rendering calls are not redacted.
Use `--no-redact` to disable Markdown redaction when an exact export is needed.

### Protected shared links

Some shared links are not publicly accessible and require authentication in
your browser. Public links use the default Puppeteer browser path. For protected
links, use your existing Chrome credentials by enabling Chrome's remote debugging
UI and running the tool while Chrome is still open.

For the Chrome DevTools MCP-style auto-connect flow in Chrome 144+:

1. Open `chrome://inspect/#remote-debugging`
2. Allow incoming debugging connections
3. Run the tool with `--existing-chrome`:

```bash
npx chat-dl --existing-chrome '<protected-share-url>'
```

## Development

Use a Node.js version allowed by `engines.node` in [`package.json`](package.json).

The `tsup` esbuild override uses the project's direct esbuild dependency to
avoid the vulnerable 0.27 release line. Remove the override when `tsup` supports
the patched version in its own dependency range.

```bash
npm install
npm start -- '<url>'
```

### Tests

```bash
npm test
```

Runs the offline regression suite against committed synthetic fixtures for
every supported provider — no network access or personal data required. See
[`tests/README.md`](tests/README.md) for coverage details and the separate
live integration workflow.

### Packaging

Run `npm test` before preparing a package. `npm pack` runs the formatting and
lint checks and rebuilds the CLI, library, and type declarations before creating
the tarball. Install that tarball in a separate directory to check the published
CLI and library entry points. `npm run public` publishes to npm and runs the same
prepack checks.

### Releasing to npm

Configure [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
for `chat-dl` once: select GitHub Actions, owner `daohoangson`, repository
`chat-dl`, and workflow filename `publish.yml`. Allow `npm publish` and leave
Environment blank. No npm token secret is needed.

Merge the version bump to `main`, then push a matching stable tag (for example,
`v0.3.0`) on that commit. The [publish workflow](.github/workflows/publish.yml)
checks that the tag matches `package.json` and that the commit is on `main`,
then tests, packs, and publishes to npm. Merging without pushing a tag does not
publish.

### Parser verification

To smoke-test the Claude Code parser and renderer against recent local transcripts:

```bash
npm run verify:claude-jsonl
```

The script checks recent `.jsonl` files under `~/.claude/projects` by default.
You can override the source and count with `CLAUDE_PROJECTS_DIR` and
`CLAUDE_JSONL_LIMIT`.

To check the URL providers against a list of known shared conversations:

```bash
npm run verify:urls
```

Each fixture records the heading count its conversation should render, so a
provider that starts dropping turns fails instead of quietly returning less.
The run bypasses the download cache, defaults to headless Chrome, and exits non-zero
on any divergence. Pass provider names to narrow it (`npm run verify:urls -- gemini`),
`--cached` to reuse downloads, and `--blocked` to also attempt fixtures that
bot protection rejects in headless Chrome.

Fixtures recorded as `broken` or `blocked` document providers that are already
failing: expected failures do not fail the run. Unexpected successes are reported
as `FIXED?` and return a nonzero exit status so the fixture can be reassessed.

To regression-test that `dir2md` and `opencode2md` keep processing every
selected candidate but exit non-zero when any export fails:

```bash
npm run verify:bulk-exit-status
```

To check the Puppeteer browser-ownership and cleanup logic:

```bash
npm run verify:puppeteer
```

The script mocks `puppeteer.connect`/`puppeteer.launch` and asserts that
borrowed browsers (connected via `PUPPETEER_BROWSER_WS_ENDPOINT`) are only
disconnected, never closed, while browsers launched by chat-dl itself are
always closed, including when setup or page cleanup fails.
