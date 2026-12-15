import { beforeEach, describe, expect, it } from "vitest";
import keyGuard, { maskSecrets } from "../examples/extensions/key-guard.ts";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "../src/core/extensions/index.ts";

type ToolResultHandler = (
	event: { content: Array<{ type: "text"; text: string }> },
	ctx: ExtensionContext,
) => Promise<{ content: Array<{ type: "text"; text: string }> } | undefined>;

type InputHandler = (event: InputEvent, ctx: ExtensionContext) => Promise<InputEventResult | undefined>;

function setup() {
	const handlers: Record<string, ToolResultHandler | InputHandler> = {};
	keyGuard({
		on: (event: string, handler: ToolResultHandler | InputHandler) => {
			handlers[event] = handler;
		},
	} as unknown as ExtensionAPI);
	const ctx = {} as ExtensionContext;
	return {
		mask: async (text: string) => {
			const result = (await (handlers.tool_result as ToolResultHandler)(
				{ content: [{ type: "text", text }] },
				ctx,
			)) as { content: Array<{ text: string }> } | undefined;
			return result?.content[0].text;
		},
		emit: (text: string) => (handlers.input as InputHandler)({ type: "input", text, source: "interactive" }, ctx),
	};
}

// Reported leak: the token value repeats under a key no rule recognises, and
// the extension only masked the assignment it matched.
const cloudflare = [
	"{",
	"\t'id': 'b7c1d2e3-4f5a-4b6c-8d9e-0a1b2c3d4e5f',",
	"\t'service_token': 'b7c1d2e3-4f5a-4b6c-8d9e-0a1b2c3d4e5f',",
	"\t'client_id': '9f8e7d6c5b4a39281706f5e4d3c2b1a0',",
	"\t'client_secret': 'cfast_9xQ2mKpL7vRtY4nB8sW1zH5jG3dF6cA0eT2uI7oP4kM9nR5vB1xC',",
	"\t'read_token': 'cfut_7Dq4LmZ0tWpN3sVk9yR2hJ6bG8fA1cE5uI0oP4nM7xQ3zT6vB9',",
	"}",
].join("\n");

describe("key-guard example", () => {
	beforeEach(() => {
		// Force the in-process fallback so the test does not depend on the binary.
		process.env.PIXI_MASK_BIN = "/nonexistent/pixi-mask";
	});

	it("masks a value repeated under an unrecognised key", async () => {
		const out = await setup().mask(cloudflare);
		expect(out).toContain("'id': 'b7c1…[REDACTED]'");
		expect(out).toContain("'service_token': 'b7c1…[REDACTED]'");
	});

	it("masks cloudflare ids and secrets", async () => {
		const out = (await setup().mask(cloudflare))!;
		for (const raw of ["b7c1d2e3-4f5a-4b6c-8d9e", "9f8e7d6c5b4a3928", "cfast_9xQ2", "cfut_7Dq4"]) {
			expect(out).not.toContain(raw);
		}
	});

	it("leaves a clean tool result untouched", async () => {
		expect(await setup().mask('$ ls -la\n{"id": "b7c1d2e3-4f5a-4b6c-8d9e-0a1b2c3d4e5f"}')).toBeUndefined();
	});

	it("leaves Debian package version epochs alone", async () => {
		const apt = [
			"Get:1 http://deb.debian.org/debian trixie-security/main arm64 passwd arm64 1:4.17.0-1+deb13u1 [1234 B]",
			"passwd_1:4.17.0-1+deb13u1",
			"Unpacking passwd (1:4.17.0-1+deb13u1) over (1:4.17.0-1+deb13u1)",
		].join("\n");
		expect(await setup().mask(apt)).toBeUndefined();
	});

	it("still masks colon assignments", async () => {
		const out = (await setup().mask('password: "abcdef1234567890abcdef"\nPASSWD : "abcdef1234567890abcdef"'))!;
		expect(out).not.toContain("abcdef1234567890abcdef");
	});

	it("masks a secret pasted into the input", async () => {
		const result = await setup().emit("export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz012345");
		expect(result).toMatchObject({ action: "transform" });
		expect((result as { text: string }).text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz012345");
	});

	it("masks the value, not just the keyword match", () => {
		expect(maskSecrets("token=abcdef1234567890abcdef # same: abcdef1234567890abcdef", [])).toBe(
			"token=abcd…[REDACTED] # same: abcd…[REDACTED]",
		);
	});
});
