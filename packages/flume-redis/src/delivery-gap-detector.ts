import { compareStreamIds } from "./stream-id";

export const OBSERVED_LIMIT = 100_000;

export interface GroupPosition {
	readonly lastDeliveredId: string;
	readonly entriesRead: number | "unknown";
}

export interface DetectedGap {
	readonly after: string;
	readonly through: string;
	readonly missed: number | "unknown";
}

export type GapAudit =
	| { readonly kind: "settled"; readonly gaps: readonly DetectedGap[] }
	| {
			readonly kind: "check";
			readonly after: string;
			readonly through: string;
	  };

interface CountedWindow {
	readonly read: number;
	readonly through: GroupPosition;
}

export class DeliveryGapDetector {
	private start: GroupPosition;
	private checking: CountedWindow | undefined;
	private observed = new Set<string>();

	constructor(start: GroupPosition) {
		this.start = start;
	}

	observe(id: string): void {
		if (compareStreamIds(id, this.start.lastDeliveredId) <= 0) return;

		this.observed.add(id);
		if (this.observed.size <= OBSERVED_LIMIT) return;

		this.observed.clear();
		this.start = { ...this.start, entriesRead: "unknown" };
	}

	audit(position: GroupPosition): GapAudit {
		this.checking = undefined;
		const { start } = this;
		if (compareStreamIds(position.lastDeliveredId, start.lastDeliveredId) < 0)
			return { kind: "settled", gaps: [] };

		if (start.entriesRead === "unknown" || position.entriesRead === "unknown") {
			const advanced =
				compareStreamIds(position.lastDeliveredId, start.lastDeliveredId) > 0;
			this.restartAt(position);
			return {
				kind: "settled",
				gaps: advanced ? [this.unknown(start, position)] : [],
			};
		}

		const read = position.entriesRead - start.entriesRead;
		const seen = this.observedThrough(position.lastDeliveredId);
		if (read > seen) {
			this.checking = { read, through: position };
			return {
				kind: "check",
				after: start.lastDeliveredId,
				through: position.lastDeliveredId,
			};
		}

		this.restartAt(position);
		return {
			kind: "settled",
			gaps: read < seen ? [this.unknown(start, position)] : [],
		};
	}

	settle(pending: readonly string[]): readonly DetectedGap[] {
		const { start, checking } = this;
		if (checking === undefined) return [];

		const through = checking.through.lastDeliveredId;
		if (start.entriesRead === "unknown") {
			this.restartAt({ lastDeliveredId: through, entriesRead: "unknown" });
			return [this.unknown(start, checking.through)];
		}

		const unobserved = new Set(
			pending.filter(
				(id) =>
					!this.observed.has(id) &&
					this.inWindow(id, start.lastDeliveredId, through),
			),
		).size;
		const missed = checking.read - this.observedThrough(through) - unobserved;
		this.restartAt(checking.through);
		if (missed === 0) return [];

		return [
			{
				after: start.lastDeliveredId,
				through,
				missed: missed > 0 ? missed : "unknown",
			},
		];
	}

	private restartAt(position: GroupPosition): void {
		this.start = position;
		this.checking = undefined;
		for (const id of this.observed)
			if (compareStreamIds(id, position.lastDeliveredId) <= 0)
				this.observed.delete(id);
	}

	private observedThrough(through: string): number {
		let count = 0;
		for (const id of this.observed)
			if (this.inWindow(id, this.start.lastDeliveredId, through)) count++;
		return count;
	}

	private inWindow(id: string, after: string, through: string): boolean {
		return (
			compareStreamIds(id, after) > 0 && compareStreamIds(id, through) <= 0
		);
	}

	private unknown(after: GroupPosition, through: GroupPosition): DetectedGap {
		return {
			after: after.lastDeliveredId,
			through: through.lastDeliveredId,
			missed: "unknown",
		};
	}
}
