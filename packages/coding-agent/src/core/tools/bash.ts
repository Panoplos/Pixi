import { closeSync, constants, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { openOutputFile } from "../../utils/output-files.ts";
import {
	cacheShellConfig,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	stopForegroundProcessGroup,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { aliasArguments, requireArguments } from "./argument-compat.ts";
import { DEFAULT_MAX_OUTPUT_CHARS, OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import type { TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	summary: Type.Optional(
		Type.String({ description: "Short purpose of the command, max 15 words (e.g. 'Locating the linter rules')" }),
	),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (bash defaults to 300; powershell has none)" }),
	),
});

/** Default timeout of a bash command in seconds. */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: [
		"You can inspect PI_* environment variables for current model and session details.",
		`Start servers and long jobs in the background (nohup CMD > /tmp/NAME.log 2>&1 &); they keep running after the call returns and after you finish. A command is stopped after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds unless you pass a larger timeout.`,
	],
} as const;

function prepareShellArguments(tool: string, input: unknown): BashToolInput {
	const aliased = aliasArguments(input, {
		cmd: "command",
		script: "command",
		timeout_seconds: "timeout",
		timeoutSeconds: "timeout",
		timeout_sec: "timeout",
	});
	if (aliased && typeof aliased === "object" && !Array.isArray(aliased)) {
		const record = aliased as Record<string, unknown>;
		if (typeof record.timeout === "string" && /^\d+(\.\d+)?$/.test(record.timeout)) {
			record.timeout = Number(record.timeout);
		}
	}
	return requireArguments(tool, aliased, { command: "string", summary: "string (max 15 words)", timeout: "seconds" }, [
		"command",
	]) as BashToolInput;
}

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	/** Whether the timed-out command ran locally and only its foreground was stopped. */
	readonly backgroundJobsSurvive: boolean;

	constructor(
		timeout: number | undefined,
		shellExit: { exitCode: number; afterSeconds: number } | undefined,
		backgroundJobsSurvive = false,
	) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
		this.backgroundJobsSurvive = backgroundJobsSurvive;
	}
}

interface LocalShellSpawn {
	shell: string;
	args: string[];
	commandFromStdin: boolean;
	env: NodeJS.ProcessEnv;
}

interface LocalShellExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	timeoutMs?: number;
}

/** Piped-stdio execution, the fallback when no capture file can be opened. */
async function execShellWithPipes(
	command: string,
	cwd: string,
	shell: LocalShellSpawn,
	{ onData, signal, timeout, timeoutMs }: LocalShellExecOptions,
): Promise<{ exitCode: number | null }> {
	const child = spawn(shell.shell, shell.args, {
		cwd,
		detached: process.platform !== "win32",
		env: shell.env,
		stdio: [shell.commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	if (shell.commandFromStdin) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(command);
	}
	if (child.pid) trackDetachedChildPid(child.pid);
	const startedAt = performance.now();
	let shellExitedAfterMs: number | undefined;
	child.once("exit", () => {
		shellExitedAfterMs = performance.now() - startedAt;
	});
	let timedOut = false;
	let exitedBeforeDeadlineAfterMs: number | undefined;
	let timeoutHandle: NodeJS.Timeout | undefined;
	const onAbort = () => {
		if (child.pid) killProcessTree(child.pid);
	};

	try {
		if (timeoutMs !== undefined) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
				// Also when the shell already exited: on Unix the group kill still reaches background
				// processes holding the pipes. Windows cannot find them once the shell pid is gone.
				if (child.pid) killProcessTree(child.pid);
			}, timeoutMs);
		}
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		const exitCode = await waitForChildProcess(child);
		if (signal?.aborted) throw new Error("aborted");
		const signalCode = child.signalCode;
		const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
		if (timedOut) {
			throw new ShellTimeoutError(
				timeout,
				exitedBeforeDeadlineAfterMs !== undefined
					? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
					: undefined,
			);
		}
		return { exitCode: resolvedExitCode };
	} finally {
		if (child.pid) untrackDetachedChildPid(child.pid);
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (signal) signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Execute a command with stdout and stderr redirected to a capture file. A background job that
 * keeps the descriptor can write forever without blocking this call or dying of SIGPIPE when it
 * returns, and a timeout can stop only the foreground process group.
 */
async function execShellWithCapture(
	command: string,
	cwd: string,
	shell: LocalShellSpawn,
	capture: { path: string; fd: number },
	{ onData, signal, timeout, timeoutMs }: LocalShellExecOptions,
): Promise<{ exitCode: number | null }> {
	const outputPath = capture.path;
	let readFd: number | undefined;
	let readOffset = 0;
	const drain = (): void => {
		try {
			const size = statSync(outputPath).size;
			if (size <= readOffset) return;
			readFd ??= openSync(outputPath, "r");
			const buffer = Buffer.alloc(size - readOffset);
			let filled = 0;
			while (filled < buffer.length) {
				const read = readSync(readFd, buffer, filled, buffer.length - filled, readOffset + filled);
				if (read <= 0) break;
				filled += read;
			}
			if (filled === 0) return;
			readOffset += filled;
			onData(filled === buffer.length ? buffer : buffer.subarray(0, filled));
		} catch {
			// The capture file is gone only after the command ended; earlier output is kept.
		}
	};

	const child = spawn(shell.shell, shell.args, {
		cwd,
		detached: process.platform !== "win32",
		env: shell.env,
		stdio: [shell.commandFromStdin ? "pipe" : "ignore", capture.fd, capture.fd],
		windowsHide: true,
	});
	closeSync(capture.fd);
	if (shell.commandFromStdin) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(command);
	}
	if (child.pid) trackDetachedChildPid(child.pid);
	const startedAt = performance.now();
	let shellExitedAfterMs: number | undefined;
	let exited = false;
	const done = new Promise<{ exitCode: number | null; signalCode: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			shellExitedAfterMs = performance.now() - startedAt;
			resolve({ exitCode: code, signalCode: sig });
		});
	});
	const drainTimer = setInterval(drain, 50);
	let timedOut = false;
	let exitedBeforeDeadlineAfterMs: number | undefined;
	let timeoutHandle: NodeJS.Timeout | undefined;
	const onAbort = () => {
		if (child.pid) killProcessTree(child.pid);
	};

	try {
		if (timeoutMs !== undefined) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
				if (!child.pid) return;
				if (process.platform === "win32") killProcessTree(child.pid);
				else void stopForegroundProcessGroup(child.pid, () => exited);
			}, timeoutMs);
		}
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		const result = await done;
		drain();
		if (signal?.aborted) throw new Error("aborted");
		const resolvedExitCode =
			result.exitCode ?? (result.signalCode ? 128 + (osConstants.signals[result.signalCode] ?? 0) : 1);
		if (timedOut) {
			throw new ShellTimeoutError(
				timeout,
				exitedBeforeDeadlineAfterMs !== undefined
					? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
					: undefined,
				true,
			);
		}
		return { exitCode: resolvedExitCode };
	} finally {
		clearInterval(drainTimer);
		if (readFd !== undefined) {
			try {
				closeSync(readFd);
			} catch {
				// Already closed.
			}
		}
		if (child.pid) untrackDetachedChildPid(child.pid);
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (signal) signal.removeEventListener("abort", onAbort);
		try {
			unlinkSync(outputPath);
		} catch {
			// A background job on Windows may still hold the file.
		}
	}
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(shellName: string, resolveShellConfig: () => ShellConfig): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			const transport = shellConfig.commandTransport ?? "argv";
			const shell: LocalShellSpawn = {
				shell: shellConfig.shell,
				args: transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
				commandFromStdin: transport === "stdin",
				env:
					transport === "env"
						? { ...(env ?? getShellEnv()), [SHELL_COMMAND_ENV_VAR]: command }
						: (env ?? getShellEnv()),
			};
			const options: LocalShellExecOptions = { onData, signal, timeout, timeoutMs };
			let capture: { path: string; fd: number } | undefined;
			try {
				capture = openOutputFile("pi-shell", ".log");
			} catch {
				capture = undefined;
			}
			if (!capture) return execShellWithPipes(command, cwd, shell, options);
			return execShellWithCapture(command, cwd, shell, capture, options);
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	return createLocalShellOperations(
		"bash",
		cacheShellConfig(() => getShellConfig(options?.shellPath)),
	);
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
	/** Timeout applied when the call does not set one, in seconds. */
	defaultTimeoutSeconds?: number;
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output over ${DEFAULT_MAX_OUTPUT_CHARS} chars keeps its start and end; the full output is saved to a temp file. ${
			config.defaultTimeoutSeconds
				? `A command is stopped after ${config.defaultTimeoutSeconds} seconds unless timeout is set (in seconds); background jobs it started keep running.`
				: "Optionally provide a timeout in seconds."
		} Set summary to a short (max 15 words) purpose of the command for display.`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		prepareArguments: (input: unknown) => prepareShellArguments(config.name, input),
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
			const effectiveTimeout = timeout ?? config.defaultTimeoutSeconds;
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// The file path is only final after closing: a write can still fail while the file flushes.
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const text = snapshot.content || emptyText;
				const details: BashToolDetails | undefined = snapshot.truncation.truncated
					? { truncation: snapshot.truncation, ...outputFileDetails(snapshot) }
					: undefined;
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout: effectiveTimeout,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						if (err instanceof ShellTimeoutError && err.backgroundJobsSurvive) {
							status +=
								". The command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout, or in the background.";
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
	defaultTimeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS,
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
