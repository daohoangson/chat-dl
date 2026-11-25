import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import type { CommandModule } from "yargs";
import type { Provider } from "../common";
import { SecretRedactor } from "../common/secrets";
import {
	createCodexSessionDiscoveryContext,
	getProviderByPath,
	renderMarkdownFromPath,
	type SessionDiscoveryContext,
	shouldSkipSubagentDirectory,
	shouldSkipSubagentPath,
} from "../providers";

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
}

interface CollectResult {
	candidates: CandidateFile[];
	skipped: number;
}

function collectCandidates(
	inputDir: string,
	baseInputDir: string,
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
			const subResult = collectCandidates(
				inputPath,
				baseInputDir,
				discoveryContext,
			);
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
		// A conversation with pending SQLite writes can be newer than its main file.
		const wal =
			provider === "antigravity"
				? statSync(`${inputPath}-wal`, { throwIfNoEntry: false })
				: undefined;
		candidates.push({
			path: inputPath,
			provider,
			mtimeMs: wal?.size ? Math.max(fileMtime, wal.mtimeMs) : fileMtime,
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

	const selected = sorted.filter((candidate) => {
		if (sinceMs !== null && candidate.mtimeMs < sinceMs) return false;
		if (untilMs !== null && candidate.mtimeMs > untilMs) return false;
		if (providers && !providers.has(candidate.provider)) return false;
		if (match && !candidate.path.toLowerCase().includes(match)) return false;
		return true;
	});

	const limited =
		args.limit !== undefined ? selected.slice(0, args.limit) : selected;

	return {
		selected: limited,
		filtered: candidates.length - limited.length,
	};
}

async function renderCandidate(
	candidate: CandidateFile,
	outputDir: string,
	baseInputDir: string,
	discoveryContext: SessionDiscoveryContext,
	redact: boolean,
	skipToolOutputs: boolean,
): Promise<boolean> {
	const relativePath = relative(baseInputDir, candidate.path);

	try {
		const redactor = redact ? new SecretRedactor() : undefined;
		const rendered = renderMarkdownFromPath(
			candidate.path,
			discoveryContext,
			redactor?.protect,
			skipToolOutputs,
		);
		const markdown = redactor ? await redactor.finish(rendered) : rendered;

		// Maintain relative path structure
		const relativeDir = dirname(relativePath);
		const outputName = `${basename(candidate.path, extname(candidate.path))}.md`;
		const outputPath = join(outputDir, relativeDir, outputName);

		// Ensure output subdirectory exists
		mkdirSync(dirname(outputPath), { recursive: true });

		writeFileSync(outputPath, markdown);
		console.log(`✓ ${relativePath} → ${join(relativeDir, outputName)}`);
		return true;
	} catch (error) {
		console.error(
			`✗ ${relativePath}: ${error instanceof Error ? error.message : error}`,
		);
		return false;
	}
}

async function handler(args: Dir2mdArgs) {
	const { input, output } = args;

	// Ensure output directory exists
	mkdirSync(output, { recursive: true });

	const discoveryContext = createCodexSessionDiscoveryContext();
	const { candidates, skipped } = collectCandidates(
		input,
		input,
		discoveryContext,
	);
	const { selected, filtered } = filterCandidates(candidates, args);

	let processed = 0;
	let errored = 0;
	for (const candidate of selected) {
		if (
			await renderCandidate(
				candidate,
				output,
				input,
				discoveryContext,
				args.redact,
				args.skipToolOutputs,
			)
		) {
			processed++;
		} else {
			errored++;
		}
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
					"Only include files modified at/after this date (parsed by Date(), e.g. 2026-08-01)",
			})
			.option("until", {
				type: "string",
				description:
					"Only include files modified at/before this date (parsed by Date(), e.g. 2026-08-15)",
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
					"Only include files whose path contains this substring (case-insensitive)",
			})
			.option("limit", {
				type: "number",
				description: "Keep only the N most recently modified matching files",
			});
	},
	handler,
};
