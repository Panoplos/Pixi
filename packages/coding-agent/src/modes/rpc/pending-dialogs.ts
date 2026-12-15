/**
 * The dialogs an interactive session shows in its terminal, tracked so a peer on the
 * session's RPC socket learns that the agent is waiting for the user, and can answer
 * one in the user's place.
 *
 * A dialog is only ever the one visible selector, so the last entry is the one a peer
 * sees; the others are hidden behind it and close when the visible one resolves.
 */

import { randomUUID } from "node:crypto";

export interface PendingDialog {
	id: string;
	title: string;
	options: string[];
}

export type DialogEvent = { type: "opened" | "closed"; dialog: PendingDialog };

export class PendingDialogs {
	private readonly dialogs = new Map<
		string,
		{ dialog: PendingDialog; choose: (option: string | undefined) => void }
	>();
	private readonly listeners = new Set<(event: DialogEvent) => void>();

	/** Register a dialog that `choose` resolves, and announce it. Returns the id a peer answers. */
	open(request: { title: string; options: string[] }, choose: (option: string | undefined) => void): string {
		const id = randomUUID();
		const dialog = { id, ...request };
		this.dialogs.set(id, { dialog, choose });
		this.emit("opened", dialog);
		return id;
	}

	/** Drop a dialog the terminal closed itself. */
	close(id: string): void {
		const entry = this.dialogs.get(id);
		if (!entry) return;
		this.dialogs.delete(id);
		this.emit("closed", entry.dialog);
	}

	/**
	 * Answer a dialog as the user: one of its options, or undefined to cancel. `choose` is the
	 * terminal's own resolution path, so the dialog closes there too. False once it closed.
	 */
	answer(id: string, option: string | undefined): boolean {
		const entry = this.dialogs.get(id);
		if (!entry) return false;
		this.close(id);
		entry.choose(option);
		return true;
	}

	/** The dialog on top, which a peer that connects while the agent waits still needs to see. */
	current(): PendingDialog | undefined {
		return [...this.dialogs.values()].at(-1)?.dialog;
	}

	subscribe(listener: (event: DialogEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(type: DialogEvent["type"], dialog: PendingDialog): void {
		for (const listener of this.listeners) listener({ type, dialog });
	}
}
