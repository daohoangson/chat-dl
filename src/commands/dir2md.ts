import {
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	basename,
	dirname,
	extname,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandModule } from "yargs";
import type { Provider } from "../common";
import { type ForkMarkdownLinks, markdownAnchor } from "../common/forks";
import { SecretRedactor } from "../common/secrets";
import {
	createCodexSessionDiscoveryContext,
	getProviderByPath,
	renderMarkdownFromPath,
	type SessionDiscoveryContext,
	shouldSkipSubagentDirectory,
	shouldSkipSubagentPath,
} from "../providers";
import { readSessionMetadata } from "../providers/antigravity";

interface Dir2mdArgs {
	input: string;
	output: string;
	since: string | undefined;
	until: string | undefined;
	provider: string[] | undefined;
	match: string | undefined;
	limit: number | undefined;
	redact: boolean;
	skipToolOutputs: boolean;
}

interface CandidateFile {
	path: string;
	provider: Provider;
	mtimeMs: number;
	antigravity: ReturnType<typeof readSessionMetadata> | undefined;
}

interface CollectResult {
	candidates: CandidateFile[];
	skipped: number;
}

function collectCandidates(
	inputDir: string,
	discoveryContext: SessionDiscoveryContext,
): CollectResult {
	const entries = readdirSync(inputDir, { withFileTypes: true });
	const candidates: CandidateFile[] = [];
	let skipped = 0;

	for (const entry of entries) {
		const inputPath = join(inputDir, entry.name);

		if (entry.isDirectory()) {
			if (shouldSkipSubagentDirectory(entry.name)) {
				continue;
			}
			const subResult = collectCandidates(inputPath, discoveryContext);
			candidates.push(...subResult.candidates);
			skipped += subResult.skipped;
			continue;
		}

		const provider = getProviderByPath(inputPath);
		if (!provider) {
			skipped++;
			continue;
		}
		if (
			provider === "codex-cli" &&
			shouldSkipSubagentPath(inputPath, discoveryContext)
		) {
			continue;
		}

		const fileMtime = statSync(inputPath).mtimeMs;
		const antigravity =
			provider === "antigravity" ? readSessionMetadata(inputPath) : undefined;
		const sessionMtime =
			toMilliseconds(antigravity?.lastModifiedTime) ?? fileMtime;
		// A conversation with pending SQLite writes can be newer than its main file.
		const wal =
			provider === "antigravity"
				? statSync(`${inputPath}-wal`, { throwIfNoEntry: false })
				: undefined;
		candidates.push({
			path: inputPath,
			provider,
			mtimeMs: wal?.size ? Math.max(sessionMtime, wal.mtimeMs) : sessionMtime,
			antigravity,
		});
	}

	return { candidates, skipped };
}

function parseDateBoundary(
	label: string,
	value: string | undefined,
): number | null {
	if (!value) return null;
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) {
		throw new Error(`Invalid --${label} date: ${value}`);
	}
	return parsed.getTime();
}

function toMilliseconds(date: string | undefined): number | undefined {
	if (!date) return undefined;
	const millis = Date.parse(date);
	return Number.isFinite(millis) ? millis : undefined;
}

function workspacePath(uri: string): string {
	try {
		return fileURLToPath(uri, { windows: false });
	} catch {
		return uri;
	}
}

function matchesCandidate(
	candidate: CandidateFile,
	substring: string,
): boolean {
	if (candidate.path.toLowerCase().includes(substring)) return true;
	const session = candidate.antigravity;
	if (!session) return false;
	return (
		session.title?.toLowerCase().includes(substring) === true ||
		session.workspaceUris?.some(
			(uri) =>
				uri.toLowerCase().includes(substring) ||
				workspacePath(uri).toLowerCase().includes(substring),
		) === true
	);
}

function antigravityKey(path: string, id: string): string {
	return `${dirname(path)}\0${id.toLowerCase()}`;
}

function topLevelCandidates(
	candidates: CandidateFile[],
	matched: CandidateFile[],
): CandidateFile[] {
	const antigravitySessions = new Map<string, CandidateFile>();
	for (const candidate of candidates) {
		if (candidate.antigravity) {
			antigravitySessions.set(
				antigravityKey(candidate.path, candidate.antigravity.id),
				candidate,
			);
		}
	}
	const matches = new Set(matched);
	// Selected ancestors render descendants even when an intervening session
	// falls outside the filter. Keep independently selected children reachable.
	return matched.filter((candidate) => {
		const session = candidate.antigravity;
		if (!session?.parentId) return true;
		let parentId: string | undefined = session.parentId;
		const seen = new Set([antigravityKey(candidate.path, session.id)]);
		let hasSelectedParent = false;
		while (parentId) {
			const parentKey = antigravityKey(candidate.path, parentId);
			if (seen.has(parentKey)) return true;
			const parent = antigravitySessions.get(parentKey);
			if (!parent) break;
			seen.add(parentKey);
			hasSelectedParent ||= matches.has(parent);
			parentId = parent.antigravity?.parentId;
		}
		return !hasSelectedParent;
	});
}

function filterCandidates(
	candidates: CandidateFile[],
	args: Dir2mdArgs,
): { selected: CandidateFile[]; filtered: number } {
	const sinceMs = parseDateBoundary("since", args.since);
	const untilMs = parseDateBoundary("until", args.until);
	const providers = args.provider?.length
		? new Set(args.provider.flatMap((p) => p.split(",")).map((p) => p.trim()))
		: null;
	const match = args.match?.toLowerCase();

	// Most recently modified first, so --limit keeps the latest sessions.
	const sorted = [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs);

	const matched = sorted.filter((candidate) => {
		if (sinceMs !== null && candidate.mtimeMs < sinceMs) return false;
		if (untilMs !== null && candidate.mtimeMs > untilMs) return false;
		if (providers && !providers.has(candidate.provider)) return false;
		if (match && !matchesCandidate(candidate, match)) return false;
		return true;
	});
	const selected = topLevelCandidates(candidates, matched);

	const limited =
		args.limit !== undefined ? selected.slice(0, args.limit) : selected;

	return {
		selected: limited,
		filtered: candidates.length - limited.length,
	};
}

function candidateOutputPath(
	candidate: CandidateFile,
	relativePath: string,
): string {
	const outputName = `${basename(relativePath, extname(relativePath))}.md`;
	const sourceDir = dirname(relativePath);
	const session = candidate.antigravity;
	if (!session) return join(sourceDir, outputName);

	const workspaceUri = session.workspaceUris?.find((uri) => uri.trim());
	const workspace = workspaceUri
		? workspacePath(workspaceUri)
				.replace(/^[\\/]+/, "")
				.replace(/[<>:"/\\|?*\p{Cc}]/gu, "-")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 80)
				.replace(/[. ]+$/, "")
		: "";
	const createdAt = toMilliseconds(session.createdAt);
	const date =
		createdAt === undefined
			? "unknown-date"
			: new Date(createdAt).toISOString().slice(0, 10);
	return join(sourceDir, workspace || "unknown-workspace", date, outputName);
}

async function renderCandidate(
	candidate: CandidateFile,
	outputPath: string,
	baseInputDir: string,
	discoveryContext: SessionDiscoveryContext,
	redact: boolean,
	skipToolOutputs: boolean,
	forkLinks: ForkMarkdownLinks,
): Promise<boolean> {
	const relativePath = relative(baseInputDir, candidate.path);

	try {
		const redactor = redact ? new SecretRedactor() : undefined;
		const rendered = renderMarkdownFromPath(
			candidate.path,
			discoveryContext,
			redactor?.protect,
			skipToolOutputs,
			forkLinks,
		);
		const markdown = redactor ? await redactor.finish(rendered) : rendered;

		// Ensure output subdirectory exists
		mkdirSync(dirname(outputPath), { recursive: true });

		writeFileSync(outputPath, markdown);
		return true;
	} catch (error) {
		console.error(
			`✗ ${relativePath}: ${error instanceof Error ? error.message : error}`,
		);
		return false;
	}
}

function encodeDestinationSegment(segment: string): string {
	return encodeURIComponent(segment)
		.replaceAll("(", "%28")
		.replaceAll(")", "%29");
}

async function handler(args: Dir2mdArgs) {
	const { input, output } = args;

	// Ensure output directory exists
	mkdirSync(output, { recursive: true });

	const discoveryContext = createCodexSessionDiscoveryContext(input);
	const { candidates, skipped } = collectCandidates(input, discoveryContext);
	const { selected, filtered } = filterCandidates(candidates, args);

	const outputs = new Map<string, string>();
	const claudeSessions = new Map<string, string | undefined>();
	for (const candidate of candidates) {
		const path = resolve(candidate.path);
		outputs.set(
			path,
			join(output, candidateOutputPath(candidate, relative(input, path))),
		);
		if (candidate.provider === "claude-code") {
			const id = basename(path, extname(path));
			claudeSessions.set(id, claudeSessions.has(id) ? undefined : path);
		}
	}
	const planned = new Set(selected.map((candidate) => resolve(candidate.path)));
	const failed = new Set<string>();
	const dependencies = new Map<string, Map<string, Set<string>>>();
	const renderedAnchors = new Map<string, ReadonlySet<string>>();
	const render = async (
		candidate: CandidateFile,
		anchors?: ReadonlySet<string>,
	) => {
		const path = resolve(candidate.path);
		const destination = join(
			output,
			candidateOutputPath(candidate, relative(input, path)),
		);
		const linkedParents = new Map<string, Set<string>>();
		dependencies.set(path, linkedParents);
		if (anchors) renderedAnchors.set(path, anchors);
		else renderedAnchors.delete(path);
		const ok = await renderCandidate(
			candidate,
			destination,
			input,
			discoveryContext,
			args.redact,
			args.skipToolOutputs,
			{
				anchors,
				findClaudeSession: (id) => claudeSessions.get(id),
				linkToSession(parentPath, anchor) {
					const parent = resolve(parentPath);
					const target = outputs.get(parent);
					if (!target || failed.has(parent) || parent === path) return;
					let fragment = anchor;
					if (!planned.has(parent)) {
						try {
							if (!statSync(target).isFile()) return;
							if (
								anchor &&
								!readFileSync(target, "utf8").includes(markdownAnchor(anchor))
							)
								fragment = undefined;
						} catch {
							return;
						}
					}
					const fragments = linkedParents.get(parent) ?? new Set<string>();
					if (fragment) fragments.add(fragment);
					linkedParents.set(parent, fragments);
					const href = relative(dirname(destination), target)
						.split(sep)
						.map(encodeDestinationSegment)
						.join("/");
					return fragment
						? `${href}#${encodeDestinationSegment(fragment)}`
						: href;
				},
			},
		);
		if (!ok) failed.add(path);
	};
	for (const candidate of selected) await render(candidate);

	// Resolve forward references and drop links to failed exports. If a retry
	// fails, recompute the anchors and links required by the remaining files.
	while (true) {
		const requestedAnchors = new Map<string, Set<string>>();
		const brokenForks = new Set<string>();
		for (const [fork, parents] of dependencies) {
			if (failed.has(fork)) continue;
			for (const [parent, fragments] of parents) {
				if (failed.has(parent)) {
					brokenForks.add(fork);
				} else if (fragments.size && planned.has(parent)) {
					const anchors = requestedAnchors.get(parent) ?? new Set<string>();
					for (const fragment of fragments) anchors.add(fragment);
					requestedAnchors.set(parent, anchors);
				}
			}
		}
		let rerendered = false;
		for (const candidate of selected) {
			const path = resolve(candidate.path);
			if (failed.has(path)) continue;
			const requested = requestedAnchors.get(path);
			const rendered = renderedAnchors.get(path);
			const anchorsChanged =
				requested?.size !== rendered?.size ||
				(requested && [...requested].some((anchor) => !rendered?.has(anchor)));
			if (brokenForks.has(path) || anchorsChanged) {
				await render(candidate, requested);
				rerendered = true;
			}
		}
		if (!rerendered) break;
	}

	const errored = failed.size;
	const processed = selected.length - errored;
	for (const candidate of selected) {
		if (failed.has(resolve(candidate.path))) continue;
		const source = relative(input, candidate.path);
		console.log(`✓ ${source} → ${candidateOutputPath(candidate, source)}`);
	}
	console.log(
		`\nProcessed: ${processed}, Skipped: ${skipped}, Errored: ${errored}, Filtered: ${filtered}`,
	);
	if (errored > 0) process.exitCode = 1;
}

export const dir2md: CommandModule<unknown, Dir2mdArgs> = {
	command: "dir2md <input>",
	describe: "Recursively convert all chat files in a directory to markdown",
	builder: (yargs) => {
		return yargs
			.option("skipToolOutputs", {
				type: "boolean",
				default: false,
				description: "Omit tool outputs from markdown",
			})
			.option("redact", {
				type: "boolean",
				default: true,
				description:
					"Redact detected credentials from human messages and tool output",
			})
			.positional("input", {
				type: "string",
				description:
					"Input directory containing chat files (e.g., .jsonl or Antigravity .db)",
				demandOption: true,
			})
			.option("output", {
				type: "string",
				description: "Output directory for markdown files",
				demandOption: true,
				alias: ["o"],
			})
			.option("since", {
				type: "string",
				description:
					"Only include sessions modified at/after this date (e.g. 2026-08-01)",
			})
			.option("until", {
				type: "string",
				description:
					"Only include sessions modified at/before this date (e.g. 2026-08-15)",
			})
			.option("provider", {
				type: "string",
				array: true,
				description:
					"Only include these providers (repeat or comma-separate, e.g. --provider kiro,codex-cli)",
			})
			.option("match", {
				type: "string",
				description:
					"Match path, Antigravity title, or Antigravity workspace (case-insensitive)",
			})
			.option("limit", {
				type: "number",
				description: "Keep only the N most recently modified matching files",
			});
	},
	handler,
};
