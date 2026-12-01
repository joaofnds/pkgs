import { describe, expect, it } from "bun:test";
import { GroupPosition } from "./delivery-gap-detector";
import {
	SCAN_LIMIT,
	StreamSnapshot,
	scannedWindow,
	unreadWindow,
} from "./unread-window";

function stream(snapshot: Partial<StreamSnapshot>): StreamSnapshot {
	return {
		length: 0,
		entriesAdded: 0,
		firstEntryId: undefined,
		lastGeneratedId: "0-0",
		maxDeletedEntryId: "0-0",
		...snapshot,
	};
}

function group(
	lastDeliveredId: string,
	entriesRead: GroupPosition["entriesRead"],
): GroupPosition {
	return { lastDeliveredId, entriesRead };
}

describe(unreadWindow, () => {
	it("finds nothing when no entry ever left the stream", () => {
		const intact = stream({
			length: 5,
			entriesAdded: 5,
			firstEntryId: "100-1",
			lastGeneratedId: "100-5",
		});

		expect(unreadWindow(intact, group("0-0", "unknown"))).toEqual({
			kind: "none",
		});
	});

	describe("when the stream is empty", () => {
		const emptied = stream({ entriesAdded: 5, lastGeneratedId: "100-5" });

		it("counts every entry after the group's position as removed", () => {
			expect(unreadWindow(emptied, group("100-1", 1))).toEqual({
				kind: "removed",
				gap: { after: "100-1", through: "100-5", missed: 4 },
				resume: group("100-5", 5),
			});
		});

		it("reports an uncounted window when the group has no read counter", () => {
			expect(unreadWindow(emptied, group("100-1", "unknown"))).toEqual({
				kind: "removed",
				gap: { after: "100-1", through: "100-5", missed: "unknown" },
				resume: group("100-5", 5),
			});
		});

		it("finds nothing when the group read the last entry", () => {
			expect(unreadWindow(emptied, group("100-5", "unknown"))).toEqual({
				kind: "none",
			});
		});
	});

	describe("when the group's position is below the first retained entry", () => {
		const trimmed = stream({
			length: 2,
			entriesAdded: 5,
			firstEntryId: "100-4",
			lastGeneratedId: "100-5",
		});

		it("counts the entries removed before the first retained entry", () => {
			expect(unreadWindow(trimmed, group("100-1", 1))).toEqual({
				kind: "removed",
				gap: { after: "100-1", through: "100-3", missed: 2 },
				resume: group("100-3", 3),
			});
		});

		it("finds nothing when the first retained entry follows the group's position", () => {
			expect(unreadWindow(trimmed, group("100-3", "unknown"))).toEqual({
				kind: "none",
			});
		});

		it("finds nothing when the counter shows no unread entry was removed", () => {
			const sparse = stream({
				length: 2,
				entriesAdded: 3,
				firstEntryId: "200-0",
				lastGeneratedId: "300-0",
			});

			expect(unreadWindow(sparse, group("100-0", 1))).toEqual({
				kind: "none",
			});
		});

		it("reports an uncounted window when the group has no read counter", () => {
			expect(unreadWindow(trimmed, group("100-1", "unknown"))).toEqual({
				kind: "removed",
				gap: { after: "100-1", through: "100-3", missed: "unknown" },
				resume: group("100-3", 3),
			});
		});

		it("reports an uncounted window when the counter ran ahead of the stream", () => {
			expect(unreadWindow(trimmed, group("100-1", 4))).toEqual({
				kind: "removed",
				gap: { after: "100-1", through: "100-3", missed: "unknown" },
				resume: group("100-3", 3),
			});
		});

		it("scans the stream when an entry above the first retained one was deleted", () => {
			const fragmented = stream({
				length: 2,
				entriesAdded: 5,
				firstEntryId: "100-3",
				lastGeneratedId: "100-5",
				maxDeletedEntryId: "100-4",
			});

			expect(unreadWindow(fragmented, group("100-1", 1))).toEqual({
				kind: "scan",
				after: "100-1",
				through: "100-5",
			});
		});
	});

	describe("when the group's position is within the retained entries", () => {
		it("finds nothing when no entry above it was deleted", () => {
			const settledDeleted = stream({
				length: 4,
				entriesAdded: 5,
				firstEntryId: "100-2",
				lastGeneratedId: "100-5",
				maxDeletedEntryId: "100-1",
			});

			expect(unreadWindow(settledDeleted, group("100-2", 2))).toEqual({
				kind: "none",
			});
		});

		it("scans the stream when an entry above it was deleted", () => {
			const unreadDeleted = stream({
				length: 4,
				entriesAdded: 5,
				firstEntryId: "100-1",
				lastGeneratedId: "100-5",
				maxDeletedEntryId: "100-4",
			});

			expect(unreadWindow(unreadDeleted, group("100-1", 1))).toEqual({
				kind: "scan",
				after: "100-1",
				through: "100-5",
			});
		});
	});
});

describe(scannedWindow, () => {
	const unreadDeleted = stream({
		length: 3,
		entriesAdded: 5,
		firstEntryId: "100-1",
		lastGeneratedId: "100-5",
		maxDeletedEntryId: "100-3",
	});

	it("counts the deleted entries the scan did not find", () => {
		expect(
			scannedWindow(unreadDeleted, group("100-1", 1), ["100-4", "100-5"]),
		).toEqual({
			kind: "removed",
			gap: { after: "100-1", through: "100-3", missed: 2 },
			resume: group("100-3", 3),
		});
	});

	it("resumes after the last deleted entry, counting unread entries that survived below it", () => {
		const middleDeleted = stream({
			length: 4,
			entriesAdded: 5,
			firstEntryId: "100-1",
			lastGeneratedId: "100-5",
			maxDeletedEntryId: "100-3",
		});

		expect(
			scannedWindow(middleDeleted, group("100-1", 1), [
				"100-2",
				"100-4",
				"100-5",
			]),
		).toEqual({
			kind: "removed",
			gap: { after: "100-1", through: "100-3", missed: 1 },
			resume: group("100-3", 3),
		});
	});

	it("reports an uncounted window when the group has no read counter", () => {
		expect(
			scannedWindow(unreadDeleted, group("100-1", "unknown"), [
				"100-4",
				"100-5",
			]),
		).toEqual({
			kind: "removed",
			gap: { after: "100-1", through: "100-3", missed: "unknown" },
			resume: group("100-3", 3),
		});
	});

	it("reports an uncounted window with no resume counter when the scan hit its limit", () => {
		const crowded = Array.from(
			{ length: SCAN_LIMIT + 1 },
			(_, i) => `200-${i}`,
		);

		expect(scannedWindow(unreadDeleted, group("100-1", 1), crowded)).toEqual({
			kind: "removed",
			gap: { after: "100-1", through: "100-3", missed: "unknown" },
			resume: group("100-3", "unknown"),
		});
	});
});
