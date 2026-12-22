import { entryIndexForId, type Entry } from "../session-ledger/index.js";

const HEADING = `## Current user request

The user's latest message, sent before the entries kept in context. It is the request those entries work on. Quoted word for word to the end of this summary:`;

const MAX_REQUEST_CHARS = 10_000;
/** A pasted message may take at most this share of the summary budget; memory records need the rest. */
const MAX_BUDGET_SHARE = 0.25;
const CHARS_PER_TOKEN = 4;

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block?.type === "image") return "[image]";
			return block?.type === "text" && typeof block.text === "string" ? block.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

/** Keep the start and end of an oversized message, never splitting a surrogate pair. */
function trimMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const half = Math.floor(maxChars / 2);
	const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "");
	const tail = text.slice(text.length - half).replace(/^[\uDC00-\uDFFF]/, "");
	const cut = text.length - head.length - tail.length;
	return `${head}\n\n[... ${cut} characters cut from the middle of this message ...]\n\n${tail}`;
}

/**
 * Summary section quoting the latest user message when the compaction cuts it
 * off; empty when that message is still kept in context. Extension-injected
 * context is stored as `custom_message` entries, so it never counts as a request.
 */
export function renderCutOffUserRequest(entries: Entry[], firstKeptEntryId: string, summaryMaxTokens: number): string {
	const maxChars = Math.min(MAX_REQUEST_CHARS, Math.floor(summaryMaxTokens * CHARS_PER_TOKEN * MAX_BUDGET_SHARE));
	const cutIndex = entryIndexForId(entries, firstKeptEntryId);
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = entries[i].message as { role?: unknown; content?: unknown } | undefined;
		if (entries[i].type !== "message" || message?.role !== "user") continue;
		const text = userText(message.content);
		if (!text.trim()) continue;
		return i < cutIndex ? `${HEADING}\n\n${trimMiddle(text, maxChars)}` : "";
	}
	return "";
}
