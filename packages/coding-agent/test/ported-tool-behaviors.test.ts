import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("tool argument compatibility", () => {
	it("accepts bash argument aliases", () => {
		const definition = createBashToolDefinition(process.cwd());
		expect(definition.prepareArguments!({ cmd: "echo hi", timeout_seconds: "5" })).toEqual({
			command: "echo hi",
			timeout: 5,
		});
	});

	it("names every bash parameter when command is missing", () => {
		const definition = createBashToolDefinition(process.cwd());
		expect(() => definition.prepareArguments!({ summary: "x" })).toThrow(
			'bash: missing required argument "command". bash takes: command (string, required), summary (string (max 15 words), optional), timeout (seconds, optional).',
		);
	});

	it("accepts read argument aliases", () => {
		const definition = createReadToolDefinition(process.cwd());
		expect(definition.prepareArguments!({ file_path: "a.txt", start_line: 3, max_lines: 2 })).toEqual({
			path: "a.txt",
			offset: 3,
			limit: 2,
		});
		expect(() => definition.prepareArguments!({})).toThrow(/read: missing required argument "path"/);
	});

	it("accepts write argument aliases", () => {
		const definition = createWriteToolDefinition(process.cwd());
		expect(definition.prepareArguments!({ file_path: "a.txt", contents: "hello" })).toEqual({
			path: "a.txt",
			content: "hello",
		});
		expect(() => definition.prepareArguments!({ path: "a.txt" })).toThrow(
			/write: missing required argument "content"/,
		);
	});

	it("accepts edit argument aliases at both levels", () => {
		const definition = createEditToolDefinition(process.cwd());
		expect(definition.prepareArguments!({ file_path: "a.txt", old_string: "old", new_string: "new" })).toEqual({
			path: "a.txt",
			edits: [{ oldText: "old", newText: "new" }],
		});
		expect(
			definition.prepareArguments!({
				file_path: "a.txt",
				edits: [{ old_string: "old", new_string: "new" }],
			}),
		).toEqual({ path: "a.txt", edits: [{ oldText: "old", newText: "new" }] });
		expect(() => definition.prepareArguments!({ path: "a.txt" })).toThrow(/edit: missing required argument "edits"/);
	});
});

describe("bash shell behavior", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "pi-port-bash-"));
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("describes the 300 second default timeout", () => {
		const definition = createBashToolDefinition(testDir);
		expect(definition.description).toContain("stopped after 300 seconds");
	});

	it("collapses carriage-return progress lines", async () => {
		const bash = createBashToolDefinition(testDir, { exposeSessionEnvironment: false });
		const result = await bash.execute(
			"cr",
			{ command: "printf '10%%\\r50%%\\r100%%\\nnext\\n'" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		expect(text(result)).toBe("100%\nnext\n");
	});

	it.skipIf(process.platform === "win32")("keeps background jobs running when the command times out", async () => {
		const marker = join(testDir, "bg-marker.txt");
		const bash = createBashToolDefinition(testDir, { exposeSessionEnvironment: false });
		const command = `(sleep 0.5; echo alive > ${JSON.stringify(marker)}) >/dev/null 2>&1 & sleep 30`;
		await expect(
			bash.execute("bg-timeout", { command, timeout: 0.2 }, undefined, undefined, {} as ExtensionToolContext),
		).rejects.toThrow(/Command timed out after 0\.2 seconds.*background jobs it started are still running/);
		const deadline = Date.now() + 5000;
		while (!existsSync(marker) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(readFileSync(marker, "utf-8")).toBe("alive\n");
	});

	it.skipIf(process.platform === "win32")(
		"returns at the timeout while a background job keeps writing output",
		async () => {
			const bash = createBashToolDefinition(testDir, { exposeSessionEnvironment: false });
			const command = `sh -c 'for i in 1 2 3 4; do echo tick; sleep 0.1; done' & sleep 30`;
			const started = Date.now();
			await expect(
				bash.execute("bg-output", { command, timeout: 0.2 }, undefined, undefined, {} as ExtensionToolContext),
			).rejects.toThrow(/timed out/i);
			expect(Date.now() - started).toBeLessThan(3000);
		},
	);
});

describe("tool result summaries", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "pi-port-results-"));
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("edit shows the changed lines", async () => {
		writeFileSync(join(testDir, "a.txt"), "before\n");
		const definition = createEditToolDefinition(testDir);
		const result = await definition.execute(
			"edit-1",
			{ path: "a.txt", edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		const output = text(result);
		expect(output).toMatch(/^Edited a\.txt \(1 replacement\)\. Changed lines \(- old, \+ new\):/);
		expect(output).toContain("-1 before");
		expect(output).toContain("+1 after");
	});

	it("edit cuts a long diff and points at the file", async () => {
		const before = Array.from({ length: 400 }, (_, i) => `old line ${i} ${"x".repeat(20)}`).join("\n");
		const after = Array.from({ length: 400 }, (_, i) => `new line ${i} ${"y".repeat(20)}`).join("\n");
		writeFileSync(join(testDir, "big.txt"), before);
		const definition = createEditToolDefinition(testDir);
		const result = await definition.execute(
			"edit-2",
			{ path: "big.txt", edits: [{ oldText: before, newText: after }] },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		const output = text(result);
		expect(output.length).toBeLessThan(4000);
		expect(output).toContain("[... diff cut; read the file to see the rest]");
	});

	it("write reports the line and byte count", async () => {
		const definition = createWriteToolDefinition(testDir);
		const result = await definition.execute(
			"write-1",
			{ path: "a.txt", content: "a\nb\n" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		expect(text(result)).toBe("Wrote a.txt (2 lines, 4 bytes).");
	});
});
