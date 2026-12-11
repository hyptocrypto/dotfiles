/**
 * Shunt Extension — Offload I/O-heavy reads and boilerplate writes to a cheap worker model.
 *
 * Inspired by spotify/portal-ai-plugins (plugins/shunt), adapted for Pi + lean-ctx:
 *   1. Hard gate (`tool_call`): blocks full-file reads (>SHUNT_MIN_LINES) and bare
 *      cat/head/tail on large files, while still allowing lean-ctx map/signatures
 *      and targeted offset/limit reads.
 *   2. `shunt_read` tool: one-shot in-process completion via ctx.modelRegistry.complete()
 *      that keeps raw file bytes out of the main model's context.
 *   3. `shunt_write` tool: generates predictable boilerplate/tests from reference files
 *      and writes directly to disk so output never burns main-model output tokens.
 *   4. `/shunt [on|off|status]` command to toggle the read gate per session.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as path from "node:path";

const DEFAULT_MIN_LINES = 350;
const DEFAULT_MAX_CHARS = 400_000;

const WORKER_MODELS: Record<string, string[]> = {
	anthropic: ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
	"github-copilot": ["gemini-3.8-flash", "claude-haiku-4-5", "gpt-4o-mini"],
};

const FULL_READ_EXTENSIONS = new Set([
	".json",
	".yaml",
	".yml",
	".toml",
	".env",
	".xml",
	".csv",
	".md",
	".txt",
]);

const PROTECTED_PATH_FRAGMENTS = [".env", ".git/", "node_modules/"];

const BULK_READER_PROMPT = [
	"You are a precise code analyst. Read the provided files (each line is prefixed with its 1-based line number) and answer the question concisely.",
	"Output structured bullets only. No greetings, no prose, no preambles, no summaries.",
	"Lead every bullet with the exact symbol name, type, or file:line reference.",
	"Use nested bullets for details. Skip anything the caller did not ask for.",
].join(" ");

const CODE_WRITER_PROMPT = [
	"You generate code files based on a spec and reference files.",
	"Match the existing patterns, conventions, imports, naming, and style exactly.",
	"Output ONLY the raw file content — no explanations, no preambles, no markdown code fences.",
	"If the spec is ambiguous, make reasonable choices that match the patterns in the reference code.",
].join(" ");

function getMinLines(): number {
	const raw = Number(process.env.SHUNT_MIN_LINES);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MIN_LINES;
}

function getMaxChars(): number {
	const raw = Number(process.env.SHUNT_MAX_CHARS);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_CHARS;
}

function resolvePath(cwd: string, filePath: string): string {
	return path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
}

function countFileLines(resolvedPath: string): number | null {
	try {
		const stat = fs.statSync(resolvedPath);
		if (!stat.isFile()) return null;
		const content = fs.readFileSync(resolvedPath, "utf-8");
		if (content.length === 0) return 0;
		return content.split("\n").length;
	} catch {
		return null;
	}
}

function addLineNumbers(content: string): string {
	return content
		.split("\n")
		.map((line, i) => `${i + 1}: ${line}`)
		.join("\n");
}

function stripOuterCodeFences(text: string): string {
	const trimmed = text.trim();
	const lines = trimmed.split("\n");
	if (lines.length >= 2 && /^```[\w-]*\s*$/.test(lines[0]) && /^```\s*$/.test(lines[lines.length - 1])) {
		return lines.slice(1, -1).join("\n") + "\n";
	}
	return trimmed + "\n";
}

function extractShellReadTarget(command: string): string | null {
	const trimmed = command.trim();
	// Allow pipes (targeted filtering) and redirections (not reading into context)
	if (trimmed.includes("|") || trimmed.includes(">")) return null;

	const match = trimmed.match(/^(cat|head|tail|less|more)\s+(.+)$/);
	if (!match) return null;

	const tokens = match[2].trim().split(/\s+/);
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		// Skip flags like -n 50, -c 100, -100, --lines=50
		if (tok === "-n" || tok === "-c") {
			i++;
			continue;
		}
		if (tok.startsWith("-")) continue;
		return tok.replace(/^['"]|['"]$/g, "");
	}
	return null;
}

function resolveWorkerModel(ctx: ExtensionContext) {
	const override = process.env.SHUNT_WORKER_MODEL?.trim();
	if (override && override.includes("/")) {
		const slashIdx = override.indexOf("/");
		const provider = override.slice(0, slashIdx);
		const modelId = override.slice(slashIdx + 1);
		const model = ctx.modelRegistry.find(provider, modelId);
		if (model && ctx.modelRegistry.hasConfiguredAuth(model)) {
			return model;
		}
		throw new Error(
			`SHUNT_WORKER_MODEL="${override}" not found or missing auth. Check enabled providers/auth.`,
		);
	}

	const preferredProviders: string[] = [];
	if (ctx.model?.provider && WORKER_MODELS[ctx.model.provider]) {
		preferredProviders.push(ctx.model.provider);
	}
	for (const p of Object.keys(WORKER_MODELS)) {
		if (!preferredProviders.includes(p)) preferredProviders.push(p);
	}

	for (const provider of preferredProviders) {
		for (const modelId of WORKER_MODELS[provider]) {
			const model = ctx.modelRegistry.find(provider, modelId);
			if (model && ctx.modelRegistry.hasConfiguredAuth(model)) {
				return model;
			}
		}
	}

	throw new Error(
		"No authenticated shunt worker model found (tried anthropic/claude-haiku-4-5, github-copilot/gemini-3.8-flash). Set SHUNT_WORKER_MODEL=provider/model.",
	);
}

function extractResponseText(content: ReadonlyArray<{ type: string; text?: string }>): string {
	return content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

export default function (pi: ExtensionAPI) {
	let gateEnabled = true;

	pi.registerCommand("shunt", {
		description: "Toggle or check shunt large-file read gate: /shunt [on|off|status]",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "on") {
				gateEnabled = true;
			} else if (arg === "off") {
				gateEnabled = false;
			} else if (arg === "status") {
				ctx.ui.notify(`shunt read gate is ${gateEnabled ? "ON" : "OFF"} (threshold: ${getMinLines()} lines)`, "info");
				return;
			} else {
				gateEnabled = !gateEnabled;
			}
			ctx.ui.notify(
				`shunt read gate ${gateEnabled ? "enabled" : "disabled"} (threshold: ${getMinLines()} lines)`,
				gateEnabled ? "success" : "warning",
			);
		},
	});

	// Layer 1: Hard gate on full-file reads and bare cat/head/tail over SHUNT_MIN_LINES
	pi.on("tool_call", async (event, ctx) => {
		if (!gateEnabled) return undefined;
		const minLines = getMinLines();

		if (event.toolName === "ctx_read" || event.toolName === "read") {
			const input = event.input as Record<string, unknown>;
			// Allow targeted line-range reads
			if (input.offset != null || input.limit != null || input.start_line != null) {
				return undefined;
			}

			const mode = String(input.mode ?? "auto");
			if (mode === "map" || mode === "signatures" || mode === "diff" || mode.startsWith("lines:")) {
				return undefined;
			}

			const rawPath = String(input.path ?? "");
			if (!rawPath) return undefined;

			const resolved = resolvePath(ctx.cwd, rawPath);
			let stat: fs.Stats;
			try {
				stat = fs.statSync(resolved);
				if (!stat.isFile()) return undefined;
			} catch {
				return undefined;
			}

			// In ctx_read auto mode, lean-ctx already returns compact map/signatures for code files >= 8KB.
			// Only gate explicit full/raw/anchored reads, native `read`, config files, or <8KB files > minLines.
			if (event.toolName === "ctx_read" && mode === "auto") {
				const ext = path.extname(resolved).toLowerCase();
				if (!FULL_READ_EXTENSIONS.has(ext) && stat.size >= 8192) {
					return undefined;
				}
			}

			const lines = countFileLines(resolved);
			if (lines === null || lines <= minLines) return undefined;

			return {
				block: true,
				reason:
					`File "${rawPath}" is ${lines} lines (shunt threshold: ${minLines}). ` +
					`Use shunt_read(question, paths) to analyze it via a cheap worker model, ` +
					`ctx_read(mode="map"|"signatures") for structure, or pass offset+limit for exact edit lines. ` +
					`(User can run /shunt off to bypass for this session.)`,
			};
		}

		if (event.toolName === "ctx_shell" || event.toolName === "shell") {
			const command = String((event.input as Record<string, unknown>).command ?? "");
			const target = extractShellReadTarget(command);
			if (!target) return undefined;

			const resolved = resolvePath(ctx.cwd, target);
			const lines = countFileLines(resolved);
			if (lines === null || lines <= minLines) return undefined;

			return {
				block: true,
				reason:
					`File "${target}" is ${lines} lines (shunt threshold: ${minLines}). ` +
					`Use shunt_read(question, paths) instead of cat/head/tail, or ctx_read with offset+limit.`,
			};
		}

		return undefined;
	});

	// Layer 2a: shunt_read — stateless one-shot bulk reader
	pi.registerTool({
		name: "shunt_read",
		label: "Shunt Read",
		description:
			"Delegate reading large files (>350 lines) or 3+ files to a cheap worker model (Haiku/Flash). " +
			"Returns concise structured bullets with exact symbol names and file:line references while keeping raw file bytes out of main context. " +
			"Do NOT use for debugging subtle bugs or right before editing (use targeted ctx_read offset+limit to verify exact lines).",
		parameters: Type.Object({
			question: Type.String({ description: "Specific question to answer from the files" }),
			paths: Type.Array(Type.String(), {
				minItems: 1,
				description: "Relative or absolute file paths to inspect",
			}),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const maxChars = getMaxChars();
			const blocks: string[] = [];
			let totalChars = 0;

			for (const p of params.paths) {
				const resolved = resolvePath(ctx.cwd, p);
				if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
					throw new Error(`File not found or not a regular file: ${p}`);
				}
				const raw = fs.readFileSync(resolved, "utf-8");
				const numbered = addLineNumbers(raw);
				totalChars += numbered.length;
				if (totalChars > maxChars) {
					throw new Error(
						`Input exceeds SHUNT_MAX_CHARS (${maxChars}). Split paths into smaller batches.`,
					);
				}
				blocks.push(`<file path="${p}">\n${numbered}\n</file>`);
			}

			const worker = resolveWorkerModel(ctx);
			const userText = `${blocks.join("\n\n")}\n\nQuestion: ${params.question}`;

			const response = await ctx.modelRegistry.complete(
				worker,
				{
					systemPrompt: BULK_READER_PROMPT,
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: userText }],
							timestamp: Date.now(),
						},
					],
				},
				{ signal, temperature: 0.2 },
			);

			if (response.stopReason === "aborted") {
				return { content: [{ type: "text", text: "(shunt_read aborted)" }], details: {} };
			}

			const answer = extractResponseText(response.content) || "(Empty response from worker model)";
			const cost = response.usage?.cost?.total ?? 0;
			const stats = `[shunt_read: ${params.paths.length} file(s), ${(totalChars / 1000).toFixed(1)}k → ${(answer.length / 1000).toFixed(1)}k chars | ${worker.provider}/${worker.id} | $${cost.toFixed(4)}]`;

			return {
				content: [{ type: "text", text: `${answer}\n\n${stats}` }],
				details: {
					worker: `${worker.provider}/${worker.id}`,
					files: params.paths,
					inputChars: totalChars,
					outputChars: answer.length,
					cost,
				},
			};
		},
	});

	// Layer 2b: shunt_write — stateless one-shot boilerplate generator writing directly to disk
	pi.registerTool({
		name: "shunt_write",
		label: "Shunt Write",
		description:
			"Delegate boilerplate code generation (tests, config, stubs, repetitive handlers) to a cheap worker model and write directly to disk. " +
			"Requires at least one reference file whose patterns/style the output should match. " +
			"Generated code never consumes main-model output tokens or context. Review/verify after writing.",
		parameters: Type.Object({
			spec: Type.String({ description: "Clear specification of the file to generate" }),
			references: Type.Array(Type.String(), {
				minItems: 1,
				description: "Reference file path(s) to match patterns, imports, and conventions",
			}),
			target: Type.String({ description: "Output file path to write directly to disk" }),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (PROTECTED_PATH_FRAGMENTS.some((frag) => params.target.includes(frag))) {
				throw new Error(`Target path "${params.target}" is protected`);
			}

			const maxChars = getMaxChars();
			const refBlocks: string[] = [];
			let totalChars = params.spec.length;

			for (const ref of params.references) {
				const resolved = resolvePath(ctx.cwd, ref);
				if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
					throw new Error(`Reference file not found: ${ref}`);
				}
				const content = fs.readFileSync(resolved, "utf-8");
				totalChars += content.length;
				if (totalChars > maxChars) {
					throw new Error(
						`References exceed SHUNT_MAX_CHARS (${maxChars}). Pass fewer or smaller reference files.`,
					);
				}
				refBlocks.push(`<reference path="${ref}">\n${content}\n</reference>`);
			}

			const worker = resolveWorkerModel(ctx);
			const userText = `Spec:\n${params.spec}\n\nTarget path: ${params.target}\n\n${refBlocks.join("\n\n")}`;

			const response = await ctx.modelRegistry.complete(
				worker,
				{
					systemPrompt: CODE_WRITER_PROMPT,
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: userText }],
							timestamp: Date.now(),
						},
					],
				},
				{ signal, temperature: 0.2 },
			);

			if (response.stopReason === "aborted") {
				return { content: [{ type: "text", text: "(shunt_write aborted)" }], details: {} };
			}

			const rawOutput = extractResponseText(response.content);
			if (!rawOutput) {
				throw new Error("Worker model returned empty output; nothing written");
			}

			const cleaned = stripOuterCodeFences(rawOutput);
			const resolvedTarget = resolvePath(ctx.cwd, params.target);
			fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
			fs.writeFileSync(resolvedTarget, cleaned, "utf-8");

			const lineCount = cleaned.trimEnd().split("\n").length;
			const cost = response.usage?.cost?.total ?? 0;

			return {
				content: [
					{
						type: "text",
						text:
							`Wrote ${lineCount} lines to ${params.target} via ${worker.provider}/${worker.id} ($${cost.toFixed(4)}). ` +
							`Verify with tests/linter or targeted ctx_read.`,
					},
				],
				details: {
					worker: `${worker.provider}/${worker.id}`,
					target: params.target,
					references: params.references,
					lines: lineCount,
					cost,
				},
			};
		},
	});
}
