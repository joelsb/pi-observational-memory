import { posix } from "node:path";
import { serializeBranchEntries, serializeSourceAddressedBranchEntries, type RenderableEntry } from "./serialize.js";
import { estimateEntryTokens, estimateStringTokens } from "./tokens.js";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function oneLineNote(prefix: string, value: string, suffix: string): string {
	const budget = 200 - prefix.length - suffix.length;
	const quote = (text: string) => JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
	const quoted = quote(value.slice(0, budget));
	if (value.length <= budget && quoted.length <= budget) return `${prefix}${quoted}${suffix}`;

	let snippet = "";
	for (const char of value) {
		const escaped = quote(char).slice(1, -1);
		if (snippet.length + escaped.length + 3 > budget) break; // quotes and ellipsis
		snippet += escaped;
	}
	return `${prefix}"${snippet}…"${suffix}`;
}

function skillNote(name: string): string {
	return oneLineNote("[skill ", name, " text left out]");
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
	let offset = 0;
	let pending: { start: number; skill: string } | undefined;
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const start = offset;
		offset += line.length + 1;
		if (pending) {
			// An unfinished quoted block may contain the genuine opening. In
			// that case we cannot tell which text belongs to the injected block.
			if (/<skill(?=[\s>])/.test(line)) return undefined;
			if (line === "</skill>") {
				const before = text.slice(keptFrom, pending.start);
				hasOwnText ||= !!before.trim();
				parts.push(before, skillNote(pending.skill));
				keptFrom = start + line.length;
				pending = undefined;
			}
			continue;
		}
		const match = /^<skill name="([^"\r]+)" location="[^"\r]+">$/.exec(line);
		if (match && lines[i + 1]?.startsWith("References are relative to ")) pending = { start, skill: match[1] };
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
	const latestPrint = new Map<string, { tool: string; paths: string[] }>();
	const resultPaths = new Map<string, string[]>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = record(entry.message);
		if (message?.role === "toolResult" && message.isError === false && entry.id
			&& typeof message.toolCallId === "string" && typeof message.toolName === "string") {
			const print = latestPrint.get(message.toolCallId);
			if (print?.tool === message.toolName.toLowerCase()) resultPaths.set(entry.id, print.paths);
		}
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		const idsInMessage = new Set<string>();
		for (const item of message.content) {
			const call = record(item);
			if (call?.type !== "toolCall" || typeof call.id !== "string" || !call.id) continue;
			// Clear stale matches and leave reused ids from this message ambiguous.
			latestPrint.delete(call.id);
			if (idsInMessage.has(call.id)) continue;
			idsInMessage.add(call.id);
			if (typeof call.name !== "string") continue;
			const args = record(call.arguments);
			const tool = call.name.toLowerCase();
			if (tool === "read" && typeof args?.path === "string" && isSkillOrRulePath(args.path)) {
				latestPrint.set(call.id, { tool, paths: [args.path] });
			} else if (tool === "bash" && typeof args?.command === "string") {
				const paths = bashPrintPaths(args.command);
				if (paths) latestPrint.set(call.id, { tool, paths });
			}
		}
	}

	return (entry) => {
		if (entry.type === "custom_message" && entry.customType === "repo-skills") {
			const skills = record(entry.details)?.skills;
			const names = Array.isArray(skills) ? skills.filter((name): name is string => typeof name === "string" && !!name) : [];
			return omittedSource(names.length ? names.map(skillNote).join("\n") : "[repo skill text left out]");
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
		if (message?.role === "toolResult" && entry.id) {
			const paths = resultPaths.get(entry.id);
			if (paths) return omittedSource(paths.map((path) => oneLineNote("[text of ", path, " left out: skill or rule file]")).join("\n"));
		}
		return undefined;
	};
}

export function serializeObserverInput(entries: RenderableEntry[], branch: RenderableEntry[], maxTokens?: number) {
	const project = createObserverProjection(branch);
	return serializeSourceAddressedBranchEntries(entries, { maxTokens, render: (entry) => project(entry) ?? { text: serializeBranchEntries([entry]) } });
}
