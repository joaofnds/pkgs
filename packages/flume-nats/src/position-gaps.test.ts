import { describe, expect, it } from "bun:test";
import { positionGaps, removedOutside } from "./position-gaps";

describe(positionGaps, () => {
	it.each([
		["read nothing", { delivered: 0, ackFloor: 0, pending: 0 }, 9, 0],
		["read part of what goes", { delivered: 4, ackFloor: 4, pending: 0 }, 5, 0],
		[
			"read everything that goes",
			{ delivered: 9, ackFloor: 9, pending: 0 },
			0,
			0,
		],
		["read past what goes", { delivered: 15, ackFloor: 12, pending: 3 }, 0, 0],
		["hold part of what goes", { delivered: 6, ackFloor: 2, pending: 3 }, 3, 3],
		[
			"hold more past what goes",
			{ delivered: 15, ackFloor: 5, pending: 6 },
			0,
			4,
		],
	])(
		"counts a consumer that has %s below the purge",
		(_, position, neverDelivered, removedWhilePending) => {
			expect(positionGaps(position, { first: 1, purgeBelow: 10 })).toEqual({
				neverDelivered,
				removedWhilePending,
			});
		},
	);

	it("counts only what the stream still holds above an earlier removal", () => {
		expect(
			positionGaps(
				{ delivered: 2, ackFloor: 0, pending: 2 },
				{ first: 5, purgeBelow: 10 },
			),
		).toEqual({ neverDelivered: 5, removedWhilePending: 0 });
	});

	describe("when nothing lies below the purge", () => {
		it("counts nothing", () => {
			expect(
				positionGaps(
					{ delivered: 0, ackFloor: 0, pending: 0 },
					{ first: 10, purgeBelow: 10 },
				),
			).toEqual({ neverDelivered: 0, removedWhilePending: 0 });
		});
	});
});

describe(removedOutside, () => {
	describe("when the stream starts at the next message the consumer receives", () => {
		it("finds none", () => {
			expect(removedOutside({ delivered: 4 }, { first: 5 })).toBe(false);
		});
	});

	describe("when the next message the consumer receives is gone from the stream", () => {
		it("finds one", () => {
			expect(removedOutside({ delivered: 4 }, { first: 6 })).toBe(true);
		});
	});
});
