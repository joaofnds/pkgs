import { beforeEach, describe, expect, it } from "bun:test";

import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { Deadline } from "../mechanism/deadline";
import { EmittedEvent } from "../ports/emitted-event";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeClock } from "../testing/fake-clock";
import { PublishWindow } from "./publish-window";

describe(PublishWindow, () => {
	const MIB = 1024 * 1024;
	const event: EmittedEvent = {
		topic: new Topic("orders"),
		eventId: new EventId({ producer: "billing", value: "e-1" }),
	};
	let clock: FakeClock;
	let deadline: Deadline;
	let window: PublishWindow;

	beforeEach(() => {
		clock = new FakeClock();
		deadline = new Deadline(clock, 5_000);
		window = new PublishWindow();
	});

	it("holds 1,024 publishes at once", async () => {
		const admissions = Array.from({ length: 1_025 }, () =>
			window.admit(1, event, deadline),
		);

		expect({
			last: await settlesWithinATurn(admissions[1_023]),
			next: await settlesWithinATurn(admissions[1_024]),
		}).toEqual({ last: true, next: false });
	});

	it("holds 2 MiB at once", async () => {
		const filling = window.admit(2 * MIB, event, deadline);
		const next = window.admit(1, event, deadline);

		expect({
			filling: await settlesWithinATurn(filling),
			next: await settlesWithinATurn(next),
		}).toEqual({ filling: true, next: false });
	});

	it("admits as many waiting publishes as a release makes room for", async () => {
		const held = await window.admit(2 * MIB, event, deadline);
		const fitting = window.admit(MIB, event, deadline);
		const over = window.admit(MIB + 1, event, deadline);

		held.release();

		expect({
			fitting: await settlesWithinATurn(fitting),
			over: await settlesWithinATurn(over),
		}).toEqual({ fitting: true, over: false });
	});

	it("leaves no timer behind once a waiting publish is admitted", async () => {
		const held = await window.admit(2 * MIB, event, deadline);
		const waiting = window.admit(MIB, event, deadline);

		held.release();
		await waiting;

		expect(clock.pendingTimers).toBe(0);
	});

	it("has all its room again once an admitted publish that waited is released", async () => {
		const held = await window.admit(2 * MIB, event, deadline);
		const waiting = window.admit(MIB, event, deadline);
		held.release();
		const admitted = await waiting;

		admitted.release();

		expect(
			await settlesWithinATurn(window.admit(2 * MIB, event, deadline)),
		).toBe(true);
	});

	describe("when a waiting publish reaches its deadline", () => {
		it("admits a smaller one behind it", async () => {
			await window.admit(MIB, event, deadline);
			const refused = rejectionOf(
				window.admit(2 * MIB, event, new Deadline(clock, 100)),
			);
			const smaller = window.admit(MIB, event, deadline);

			clock.advance(100);
			await refused;

			expect(await settlesWithinATurn(smaller)).toBe(true);
		});

		it("never takes the room it waited for", async () => {
			const held = await window.admit(2 * MIB, event, deadline);
			const refused = rejectionOf(
				window.admit(2 * MIB, event, new Deadline(clock, 100)),
			);
			clock.advance(100);
			await refused;

			held.release();

			expect(
				await settlesWithinATurn(window.admit(2 * MIB, event, deadline)),
			).toBe(true);
		});
	});
});
