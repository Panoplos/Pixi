import { open } from "node:fs/promises";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../../utils/output-files.ts";
import type { TruncationResult } from "./truncate.ts";

/** Model-facing character limit of shell output. Over it, the start (1/3) and end (2/3) are kept. */
export const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
/** Raw output kept in memory for programmatic callers in case the full-output file cannot be used. */
const RAW_MEMORY_LIMIT = 1024 * 1024;

export interface OutputAccumulatorOptions {
	/** Character limit of the model-facing output. */
	maxChars?: number;
	tempFilePrefix?: string;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	fullOutputFile?: OutputFileResult;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function countLines(text: string): number {
	return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Incrementally tracks shell output with bounded memory.
 *
 * Carriage-return progress bars collapse to the text a terminal would show. Output over `maxChars`
 * keeps its first third and last two thirds, cut on line boundaries; the full output goes to a file
 * when it is available.
 */
export class OutputAccumulator {
	private readonly maxChars: number;
	private readonly headBudget: number;
	private readonly tailBudget: number;
	private readonly tempFilePrefix: string;
	private readonly decoder = new TextDecoder();

	private headText = "";
	private tailText = "";
	private pendingHead = "";
	private pendingTail = "";
	private pendingLength = 0;
	private trailingCR = false;
	private collapsedChars = 0;
	private completedLines = 0;

	private rawChunks: Buffer[] = [];
	private rawBufferedBytes = 0;
	private rawComplete = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private finished = false;

	private tempFile: OutputFileStream | undefined;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxChars = options.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;
		this.headBudget = Math.floor(this.maxChars / 3);
		this.tailBudget = this.maxChars - this.headBudget;
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output";
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}
		this.totalRawBytes += data.length;
		this.appendText(this.decoder.decode(data, { stream: true }));
		if (!this.tempFile && this.shouldUseTempFile()) this.ensureTempFile();
		this.tempFile?.write(data);
		this.bufferRaw(data);
	}

	finish(): void {
		if (this.finished) return;
		this.finished = true;
		this.appendText(this.decoder.decode());
		this.trailingCR = false;
		if (this.pendingLength > 0) this.emitLine(false);
		if (this.shouldUseTempFile() && !this.tempFile) this.ensureTempFile();
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const pendingOpen = this.pendingLength > 0;
		const totalChars = this.collapsedChars + this.pendingLength;
		const totalLines = this.completedLines + (pendingOpen ? 1 : 0);
		const truncated = totalChars > this.maxChars;
		if (options.persistIfTruncated && truncated) this.ensureTempFile();

		let content: string;
		let outputLines = totalLines;
		let outputBytes = this.totalDecodedBytes;
		if (!truncated) {
			content = this.tailText + (pendingOpen ? this.pendingTail : "");
		} else {
			const headSource = `${this.headText}${this.headText.length < this.headBudget && pendingOpen ? this.pendingHead : ""}`;
			const tailSource = `${this.tailText}${pendingOpen ? this.pendingTail : ""}`;
			const head = this.cutHead(headSource);
			const { text: tail, midLine } = this.cutTail(tailSource);
			const omittedChars = Math.max(0, totalChars - head.length - tail.length);
			const headLines = countLines(head);
			const tailLines = countLines(tail);
			const firstOmitted = headLines + (head.endsWith("\n") || head === "" ? 1 : 0);
			const lastOmitted = Math.max(firstOmitted, totalLines - tailLines + (midLine ? 1 : 0));
			const file = this.tempFile?.result;
			let where = "";
			if (file?.kind === "saved") {
				where = ` Full output (${totalLines} lines): ${file.path}. Search it with grep -n PATTERN ${file.path}, or print a range with sed -n 'START,ENDp' ${file.path}.`;
			} else if (file?.kind === "failed") {
				where = ` Could not save the full output: ${file.error}.`;
			}
			const marker = `${head.endsWith("\n") || head === "" ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where} ...]\n`;
			content = head + marker + tail;
			outputLines = countLines(head) + countLines(tail);
			outputBytes = byteLength(head + tail);
		}

		const truncation: TruncationResult = {
			content,
			truncated,
			truncatedBy: truncated ? "bytes" : null,
			totalLines,
			totalBytes: this.totalDecodedBytes,
			outputLines,
			outputBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines: Number.MAX_SAFE_INTEGER,
			maxBytes: this.maxChars,
		};
		return { content, truncation, fullOutputFile: truncated ? this.tempFile?.result : undefined };
	}

	/** Flush and close the temp file. Never rejects: a failed file shows up as `failed` in later snapshots. */
	async closeTempFile(): Promise<void> {
		await this.tempFile?.close();
	}

	/**
	 * The complete output, for callers that can take more than the display snapshot. Call after
	 * `finish()` and `closeTempFile()`. Output longer than `maxBytes` keeps its first and last
	 * `maxBytes / 2` bytes around an omission marker. When the full output could neither be saved nor
	 * kept in memory, only the retained tail is left.
	 */
	async readFullOutput(maxBytes: number): Promise<FullOutput> {
		const fullOutputFile = this.tempFile?.result;
		if (fullOutputFile?.kind === "saved") {
			const file = await open(fullOutputFile.path, "r");
			try {
				const size = (await file.stat()).size;
				if (size <= maxBytes) {
					return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
				}
				const headBytes = Math.floor(maxBytes / 2);
				const tailBytes = maxBytes - headBytes;
				const head = Buffer.alloc(headBytes);
				const tail = Buffer.alloc(tailBytes);
				await file.read(head, 0, headBytes, 0);
				await file.read(tail, 0, tailBytes, size - tailBytes);
				return this.joinAroundMarker(head, tail, size - headBytes - tailBytes);
			} finally {
				await file.close();
			}
		}
		if (this.rawComplete) {
			const raw = Buffer.concat(this.rawChunks);
			if (raw.length <= maxBytes) {
				return { content: new TextDecoder().decode(raw), truncated: false };
			}
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			return this.joinAroundMarker(
				raw.subarray(0, headBytes),
				raw.subarray(raw.length - tailBytes),
				raw.length - maxBytes,
			);
		}
		return this.readRetainedOutput(maxBytes);
	}

	private joinAroundMarker(head: Buffer, tail: Buffer, omittedBytes: number): FullOutput {
		// Cut at character boundaries: streaming decode holds back an incomplete trailing sequence,
		// and the tail skips leading continuation bytes.
		const headText = new TextDecoder().decode(head, { stream: true });
		let tailStart = 0;
		while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
		const tailText = new TextDecoder().decode(tail.subarray(tailStart));
		return { content: `${headText}\n\n[... ${omittedBytes} bytes omitted ...]\n\n${tailText}`, truncated: true };
	}

	private readRetainedOutput(maxBytes: number): FullOutput {
		let bytes = Buffer.from(this.tailText, "utf-8");
		if (bytes.length > maxBytes) {
			let start = bytes.length - maxBytes;
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
			bytes = bytes.subarray(start);
		}
		const tail = bytes.toString("utf-8");
		const omitted = this.totalDecodedBytes - bytes.length;
		if (omitted === 0) {
			return { content: tail, truncated: false };
		}
		return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
	}

	private appendText(text: string): void {
		if (text.length === 0) return;
		this.totalDecodedBytes += byteLength(text);
		let start = 0;
		let i = 0;
		if (this.trailingCR) {
			this.trailingCR = false;
			if (text[0] === "\n") {
				this.emitLine(true);
				i = 1;
			} else {
				this.resetPending();
			}
			start = i;
		}
		for (; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code === 10) {
				this.appendPending(text, start, i);
				this.emitLine(true);
				start = i + 1;
			} else if (code === 13) {
				if (i + 1 === text.length) {
					this.appendPending(text, start, i);
					this.trailingCR = true;
					start = text.length;
					break;
				}
				if (text.charCodeAt(i + 1) === 10) {
					this.appendPending(text, start, i);
					this.emitLine(true);
					i++;
					start = i + 1;
				} else {
					this.resetPending();
					start = i + 1;
				}
			}
		}
		if (start < text.length) this.appendPending(text, start, text.length);
	}

	private appendPending(text: string, start: number, end: number): void {
		if (end <= start) return;
		const piece = text.slice(start, end);
		if (this.pendingLength < this.headBudget) {
			this.pendingHead += piece.slice(0, this.headBudget - this.pendingLength);
		}
		this.pendingLength += piece.length;
		this.pendingTail += piece;
		if (this.pendingTail.length > this.tailBudget * 2) {
			this.pendingTail = this.pendingTail.slice(-this.tailBudget * 2);
		}
	}

	private resetPending(): void {
		this.pendingHead = "";
		this.pendingTail = "";
		this.pendingLength = 0;
	}

	private emitLine(addNewline: boolean): void {
		const suffix = addNewline ? "\n" : "";
		const lineLength = this.pendingLength;
		if (lineLength <= this.tailBudget * 2) {
			this.appendOutput(this.pendingTail + suffix);
		} else {
			this.appendHead(this.pendingHead);
			this.appendTail(this.pendingTail + suffix);
			this.collapsedChars += lineLength + suffix.length;
		}
		this.completedLines++;
		this.resetPending();
	}

	private appendOutput(piece: string): void {
		this.appendHead(piece);
		this.appendTail(piece);
		this.collapsedChars += piece.length;
	}

	private appendHead(piece: string): void {
		if (this.headText.length >= this.headBudget) return;
		this.headText += piece.slice(0, this.headBudget - this.headText.length);
	}

	private appendTail(piece: string): void {
		this.tailText += piece;
		if (this.tailText.length > this.tailBudget * 4) {
			this.tailText = this.tailText.slice(-this.tailBudget * 2);
		}
	}

	private cutHead(text: string): string {
		if (text.length <= this.headBudget) return text;
		const newline = text.lastIndexOf("\n", this.headBudget - 1);
		if (newline < this.headBudget / 2) return text.slice(0, this.headBudget);
		return text.slice(0, newline + 1);
	}

	private cutTail(text: string): { text: string; midLine: boolean } {
		if (text.length <= this.tailBudget) return { text, midLine: false };
		let start = text.length - this.tailBudget;
		const newline = text.indexOf("\n", start);
		if (newline === -1 || newline - start > this.tailBudget / 2) {
			return { text: text.slice(start), midLine: start > 0 && text[start - 1] !== "\n" };
		}
		start = newline + 1;
		return { text: text.slice(start), midLine: false };
	}

	private shouldUseTempFile(): boolean {
		return this.collapsedChars + this.pendingLength > this.maxChars || this.totalRawBytes > RAW_MEMORY_LIMIT;
	}

	private ensureTempFile(): OutputFileStream {
		if (this.tempFile) return this.tempFile;
		const tempFile = createOutputFileStream(this.tempFilePrefix, ".log");
		this.tempFile = tempFile;
		for (const chunk of this.rawChunks) tempFile.write(chunk);
		return tempFile;
	}

	private bufferRaw(data: Buffer): void {
		if (!this.rawComplete) return;
		if (this.rawBufferedBytes + data.length > RAW_MEMORY_LIMIT) {
			this.rawChunks = [];
			this.rawBufferedBytes = 0;
			this.rawComplete = false;
			return;
		}
		this.rawChunks.push(data);
		this.rawBufferedBytes += data.length;
	}
}
