import { isDeepStrictEqual } from "node:util";
import {
	type CodexCliLine,
	isResponseItemLine,
	type ResponseItemLine,
	type ResponseItemPayload,
} from "./models";

function* responsesWithTurns(lines: CodexCliLine[]) {
	let anchor: string | undefined;
	for (const [index, line] of lines.entries()) {
		const startsTurn =
			line.type === "event_msg" && line.payload.type === "task_started";
		if (startsTurn || line.type === "turn_context") {
			const turnId = line.payload.turn_id;
			if (typeof turnId === "string" && /^[\w-]+$/.test(turnId)) {
				anchor = `turn-${turnId}`;
			} else if (startsTurn) {
				anchor = undefined;
			}
		}
		if (isResponseItemLine(line)) yield { index, line, anchor };
	}
}

export function turnAnchors(
	lines: CodexCliLine[],
): Map<ResponseItemLine, string> {
	const anchors = new Map<ResponseItemLine, string>();
	const seen = new Set<string>();
	for (const { line, anchor } of responsesWithTurns(lines)) {
		if (!anchor || seen.has(anchor)) continue;
		anchors.set(line, anchor);
		seen.add(anchor);
	}
	return anchors;
}

function isSameResponse(
	a: ResponseItemPayload,
	b: ResponseItemPayload,
): boolean {
	if (a.type !== b.type || a.role !== b.role) return false;
	const hasItemIds =
		typeof a.id === "string" && a.id && typeof b.id === "string" && b.id;
	if (hasItemIds && a.id !== b.id) return false;
	if (hasItemIds && a.type === "reasoning") return true;
	const sameCall =
		typeof a.call_id === "string" &&
		a.call_id.length > 0 &&
		a.call_id === b.call_id;
	if (!hasItemIds && !sameCall) return isDeepStrictEqual(a, b);

	// An inherited call can receive different results in the source and fork.
	return (
		a.call_id === b.call_id &&
		a.name === b.name &&
		isDeepStrictEqual(a.content, b.content) &&
		isDeepStrictEqual(a.output, b.output) &&
		isDeepStrictEqual(a.arguments, b.arguments) &&
		isDeepStrictEqual(a.input, b.input) &&
		isDeepStrictEqual(a.tools, b.tools)
	);
}

export function trimForkHistory(
	lines: CodexCliLine[],
	sourceLines: CodexCliLine[],
): { lines: CodexCliLine[]; anchor?: string } {
	const source = responsesWithTurns(sourceLines);
	let sharedThrough = -1;
	let anchor: string | undefined;
	for (const response of responsesWithTurns(lines)) {
		const next = source.next();
		if (
			next.done ||
			!isSameResponse(response.line.payload, next.value.line.payload)
		) {
			break;
		}
		sharedThrough = response.index;
		anchor = next.value.anchor;
	}
	if (sharedThrough < 0) return { lines };
	return {
		// Keep turn and usage metadata. Fork rollouts can record a new turn
		// before writing the inherited response items.
		lines: lines.filter(
			(line, index) => index > sharedThrough || !isResponseItemLine(line),
		),
		...(anchor ? { anchor } : {}),
	};
}
