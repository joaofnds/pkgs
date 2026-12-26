import { describe, expect, it } from "bun:test";

import { positionGaps, removedOutside } from "./position-gaps";

describe(positionGaps, () => {
	it.each([
		{
			progress: "read nothing",
			position: { delivered: 0, ackFloor: 0, pending: 0 },
			neverDelivered: 9,
			removedWhilePending: 0,
		},
		{
			progress: "read part of what goes",
			position: { delivered: 4, ackFloor: 4, pending: 0 },
			neverDelivered: 5,
			removedWhilePending: 0,
		},
		{
			progress: "read everything that goes",
			position: { delivered: 9, ackFloor: 9, pending: 0 },
			neverDelivered: 0,
			removedWhilePending: 0,
		},
		{
			progress: "read past what goes",
			position: { delivered: 15, ackFloor: 12, pending: 3 },
			neverDelivered: 0,
			removedWhilePending: 0,
		},
		{
			progress: "held part of what goes",
			position: { delivered: 6, ackFloor: 2, pending: 3 },
			neverDelivered: 3,
			removedWhilePending: 3,
		},
		{
			progress: "held more past what goes",
			position: { delivered: 15, ackFloor: 5, pending: 6 },
			neverDelivered: 0,
			removedWhilePending: 4,
		},
	])(
		"counts $neverDelivered never delivered and $removedWhilePending removed while pending for a consumer that has $progress",
		({ position, neverDelivered, removedWhilePending }) => {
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
