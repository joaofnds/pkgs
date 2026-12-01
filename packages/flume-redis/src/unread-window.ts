import { DetectedGap, GroupPosition } from "./delivery-gap-detector";
import { compareStreamIds, predecessor } from "./stream-id";

export const SCAN_LIMIT = 256;

export interface StreamSnapshot {
	readonly length: number;
	readonly entriesAdded: number;
	readonly firstEntryId: string | undefined;
	readonly lastGeneratedId: string;
	readonly maxDeletedEntryId: string;
}

export type UnreadWindow =
	| { readonly kind: "none" }
	| {
			readonly kind: "removed";
			readonly gap: DetectedGap;
			readonly resume: GroupPosition;
	  }
	| { readonly kind: "scan"; readonly after: string; readonly through: string };

export type ScannedWindow = Exclude<UnreadWindow, { readonly kind: "scan" }>;

export function unreadWindow(
	stream: StreamSnapshot,
	group: GroupPosition,
): UnreadWindow {
	const after = group.lastDeliveredId;
	if (stream.entriesAdded === stream.length) return { kind: "none" };

	if (stream.firstEntryId === undefined) {
		if (compareStreamIds(stream.lastGeneratedId, after) <= 0)
			return { kind: "none" };
		return removed(
			after,
			{
				lastDeliveredId: stream.lastGeneratedId,
				entriesRead: stream.entriesAdded,
			},
			unreadBefore(stream.entriesAdded, group),
		);
	}

	const fragmented =
		compareStreamIds(stream.maxDeletedEntryId, stream.firstEntryId) >= 0;
	if (compareStreamIds(after, stream.firstEntryId) < 0 && !fragmented) {
		const through = predecessor(stream.firstEntryId);
		if (through === after) return { kind: "none" };
		const counted = stream.entriesAdded - stream.length;
		return removed(
			after,
			{ lastDeliveredId: through, entriesRead: counted },
			unreadBefore(counted, group),
		);
	}

	if (compareStreamIds(stream.maxDeletedEntryId, after) <= 0)
		return { kind: "none" };
	return { kind: "scan", after, through: stream.lastGeneratedId };
}

export function scannedWindow(
	stream: StreamSnapshot,
	group: GroupPosition,
	present: readonly string[],
): ScannedWindow {
	const after = group.lastDeliveredId;
	const through = stream.maxDeletedEntryId;
	if (present.length > SCAN_LIMIT)
		return removed(
			after,
			{ lastDeliveredId: through, entriesRead: "unknown" },
			"unknown",
		);

	const above = present.filter((id) => compareStreamIds(id, through) > 0);
	return removed(
		after,
		{
			lastDeliveredId: through,
			entriesRead: stream.entriesAdded - above.length,
		},
		unreadBefore(stream.entriesAdded - present.length, group),
	);
}

function unreadBefore(
	counted: number,
	group: GroupPosition,
): number | "unknown" {
	return group.entriesRead === "unknown"
		? "unknown"
		: counted - group.entriesRead;
}

function removed(
	after: string,
	resume: GroupPosition,
	missed: number | "unknown",
): ScannedWindow {
	if (missed === 0) return { kind: "none" };

	return {
		kind: "removed",
		gap: {
			after,
			through: resume.lastDeliveredId,
			missed: missed === "unknown" || missed < 0 ? "unknown" : missed,
		},
		resume,
	};
}
