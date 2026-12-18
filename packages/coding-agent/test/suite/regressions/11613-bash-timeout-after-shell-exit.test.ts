import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBashTool } from "../../../src/core/tools/bash.ts";

/**
 * Regression test for https://github.com/earendil-works/pi/issues/11613
 *
 * Bash output goes to a capture file instead of a pipe, so a background process that inherited
 * stdout/stderr can no longer keep the tool waiting after the shell exited. The call returns with the
 * shell's own exit code and output written up to then; the background process keeps running.
 *
 * Unix only.
 */
describe.skipIf(process.platform === "win32")("issue #11613 bash timeout after the shell exited", () => {
	const bashTool = createBashTool(tmpdir());

	async function runExpectingTimeout(command: string, timeout: number): Promise<string> {
		const error = await bashTool.execute("test-11613", { command, timeout }).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		return (error as Error).message;
	}

	it("returns the shell's exit code without waiting for background writers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-11613-"));
		const pidFile = join(dir, "ticker.pid");
		const ticker = `"${process.execPath}" -e "let i = 0; setInterval(() => console.log('tick ' + i++), 20)"`;
		try {
			const result = await bashTool.execute("test-11613", {
				command: `${ticker} & echo $! > ${JSON.stringify(pidFile)}; sleep 0.2; echo boom >&2; exit 3`,
				timeout: 5,
			});
			const output = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("\n");
			expect(result.isError).toBe(true);
			expect(output).toContain("boom");
			expect(output).toContain("Command exited with code 3");
			expect(output).not.toContain("timed out");
		} finally {
			try {
				process.kill(Number(readFileSync(pidFile, "utf-8").trim()), "SIGKILL");
			} catch {
				// The ticker already exited.
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("explains that background jobs keep running when the deadline hits", async () => {
		const message = await runExpectingTimeout("echo started; sleep 30", 0.3);
		expect(message).toMatch(/started\s+Command timed out after 0\.3 seconds\./);
		expect(message).toContain("background jobs it started are still running");
	});
});
