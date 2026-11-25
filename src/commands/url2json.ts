import { writeFileSync } from "node:fs";
import type { CommandModule } from "yargs";
import {
	downloadJsonFromUrl,
	isLocalPath,
	parseJsonFromPath,
} from "../providers";

interface Url2jsonArgs {
	existingChrome: boolean;
	output: string;
	url: string;
}

async function handler(args: Url2jsonArgs) {
	const json = isLocalPath(args.url)
		? parseJsonFromPath(args.url)
		: await downloadJsonFromUrl(args.url, {
				existingChrome: args.existingChrome,
			});
	const output = JSON.stringify(json);
	if (args.output === "-") {
		process.stdout.write(output);
	} else {
		writeFileSync(args.output, output);
	}
}

export const url2json: CommandModule<unknown, Url2jsonArgs> = {
	command: "url2json <url>",
	describe: "Download chat data from URL or parse from local file",
	builder: (yargs) => {
		return yargs
			.positional("url", {
				type: "string",
				description:
					"URL or local session file (Claude Code, Codex CLI, and Kiro .jsonl or Antigravity .db)",
				demandOption: true,
			})
			.option("output", {
				type: "string",
				description: 'path to JSON or "-" for stdout',
				default: "-",
				alias: ["o"],
			})
			.option("existingChrome", {
				type: "boolean",
				description:
					"Use the active Chrome DevTools session for authenticated shared links",
				default: false,
				alias: ["existing-chrome"],
			});
	},
	handler,
};
