import { posix } from "node:path";
import { serializeBranchEntries, serializeSourceAddressedBranchEntries, type RenderableEntry } from "./serialize.js";
import { estimateEntryTokens, estimateStringTokens } from "./tokens.js";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function isSkillOrRulePath(path: string): boolean {
	const components = posix.normalize(path).split("/");
	const name = components.pop() ?? "";
	return name === "SKILL.md" || name === "AGENTS.md" || name === "CLAUDE.md" || name === "APPEND_SYSTEM.md"
		|| /^agents-server[^/]*\.md$/.test(name)
		|| (name.endsWith(".md") && components.includes("skills"));
}

// Recognize only a literal command line, not arbitrary shell syntax. Anything
// with expansion, redirection, a pipeline or another command stays untouched.
function bashPrintPaths(command: string): string[] | undefined {
	const word = /&&|'[^'\r\n]*'|"[^"$`\\\r\n]*"|[\w/.~@%:+,=\-]+/y;
	const tokens: string[] = [];
	let position = 0;
	while (position < command.length) {
		const start = position;
		while (command[position] === " " || command[position] === "\t") position++;
		if (position === command.length) break;
		word.lastIndex = position;
		const match = word.exec(command);
		if (!match) return undefined;
		const token = match[0];
		if (tokens.length && start === position && token !== "&&" && tokens.at(-1) !== "&&") return undefined;
		tokens.push(token);
		position = word.lastIndex;
	}

	const unquote = (token: string) => token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token;
	let cwd: string | undefined;
	if (tokens[0] === "cd" && tokens[2] === "&&") {
		cwd = unquote(tokens[1]);
		if (!cwd || cwd.startsWith("-")) return undefined;
		tokens.splice(0, 3);
	}
	if (tokens.includes("&&")) return undefined;
	const [tool, ...args] = tokens.map(unquote);
	if (tool === "head" || tool === "tail") {
		if (args[0] === "-n" && /^[+-]?\d+$/.test(args[1] ?? "")) args.splice(0, 2);
		else if (/^-\d+$/.test(args[0] ?? "")) args.shift();
	} else if (tool === "sed") {
		if (args.shift() !== "-n") return undefined;
		if (args[0] === "-e") args.shift();
		if (!/^(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?p$/.test(args.shift() ?? "")) return undefined;
	} else if (tool !== "cat") return undefined;
	if (args[0] === "--") args.shift();
	if (!args.length || args.some((path) => !path || path.startsWith("-"))) return undefined;
	const paths = args.map((path) => cwd && !posix.isAbsolute(path) && !path.startsWith("~/") ? `${cwd}/${path}` : path);
	return paths.every(isSkillOrRulePath) ? paths : undefined;
}

function omitSkillBlocks(text: string): { text: string; omitted: boolean } | undefined {
	const parts: string[] = [];
	let hasOwnText = false;
	let keptFrom = 0;
	let next = 0;
	while (next < text.length) {
		const open = text.indexOf("<skill", next);
		if (open === -1) break;
		next = open + 6;
		if (!/[\s>]/.test(text[next] ?? "")) continue;
		const startOfBody = text.indexOf(">", next);
		if (startOfBody === -1) break;
		const close = text.indexOf("</skill>", startOfBody + 1);
		if (close === -1) break;
		const name = text.slice(next, startOfBody).match(/(?:^|\s)name\s*=\s*(?:"([^"]*)"|'([^']*)')/);
		const skill = name?.[1] ?? name?.[2];
		const before = text.slice(keptFrom, open);
		hasOwnText ||= !!before.trim();
		parts.push(before, skill ? `[skill ${skill} text left out]` : "[skill text left out]");
		next = close + 8;
		keptFrom = next;
	}
	if (!parts.length) return undefined;
	const after = text.slice(keptFrom);
	parts.push(after);
	return { text: parts.join(""), omitted: !hasOwnText && !after.trim() };
}

type ProjectedSource = { text: string; omitted: boolean; tokens: number };

function omittedSource(text: string): ProjectedSource {
	return { text, omitted: true, tokens: estimateStringTokens(text) };
}

export function createObserverProjection(branch: RenderableEntry[]): (entry: RenderableEntry) => ProjectedSource | undefined {
	const printPaths = new Map<string, string[]>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = record(entry.message);
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const item of message.content) {
			const call = record(item);
			if (call?.type !== "toolCall" || typeof call.id !== "string" || typeof call.name !== "string") continue;
			const args = record(call.arguments);
			const name = call.name.toLowerCase();
			if (name === "read" && typeof args?.path === "string" && isSkillOrRulePath(args.path)) {
				printPaths.set(call.id, [args.path]);
			} else if (name === "bash" && typeof args?.command === "string") {
				const paths = bashPrintPaths(args.command);
				if (paths) printPaths.set(call.id, paths);
			}
		}
	}

	return (entry) => {
		if (entry.type === "custom_message" && entry.customType === "repo-skills") {
			const skills = record(entry.details)?.skills;
			const names = Array.isArray(skills) ? skills.filter((name): name is string => typeof name === "string" && !!name) : [];
			return omittedSource(names.length ? names.map((name) => `[skill ${name} text left out]`).join("\n") : "[repo skill text left out]");
		}
		const message = entry.type === "message" ? record(entry.message) : undefined;
		if (message?.role === "system") return omittedSource("");
		if (message?.role === "user") {
			let changed = false;
			let omitted = false;
			let substantive = false;
			const project = (text: string): string => {
				const result = omitSkillBlocks(text);
				changed ||= result !== undefined;
				omitted ||= result?.omitted === true;
				substantive ||= !result?.omitted && !!text.trim();
				return result?.text ?? text;
			};
			const content = typeof message.content === "string" ? project(message.content)
				: Array.isArray(message.content) ? message.content.map((block) => {
					if (block?.type === "text" && typeof block.text === "string") return { ...block, text: project(block.text) };
					substantive = true;
					return block;
				}) : message.content;
			if (!changed) return undefined;
			const projected = { ...entry, message: { ...message, content } };
			return { text: serializeBranchEntries([projected]), omitted: omitted && !substantive, tokens: estimateEntryTokens(projected) };
		}
		if (message?.role === "toolResult" && message.isError === false && typeof message.toolCallId === "string") {
			const paths = printPaths.get(message.toolCallId);
			if (paths) return omittedSource(paths.map((path) => `[text of ${path} left out: skill or rule file]`).join("\n"));
		}
		return undefined;
	};
}

export function serializeObserverInput(entries: RenderableEntry[], branch: RenderableEntry[], maxTokens?: number) {
	const project = createObserverProjection(branch);
	return serializeSourceAddressedBranchEntries(entries, { maxTokens, render: (entry) => project(entry) ?? { text: serializeBranchEntries([entry]) } });
}
