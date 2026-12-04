import { describe, expect, it } from "bun:test";
import {
	PublishAdmissionError,
	PublishWindow,
	type PublishWindowOptions,
} from "../index";
import { FakeClock } from "../testing/fake-clock";

function window(
	options: PublishWindowOptions = {},
	clock = new FakeClock(),
): PublishWindow {
	return new PublishWindow(clock, options);
}

function refusal(reason: PublishAdmissionError["reason"]) {
	return expect.objectContaining({
		constructor: PublishAdmissionError,
		reason,
	});
}

describe(PublishWindow, () => {
	it("charges a staged frame and its transport copy together", () => {
		const publishes = window({ maxCount: 1, maxBytes: 65536 });

		publishes.transport(20000, publishes.stage(40000));

		expect(publishes.snapshot()).toEqual({ count: 1, bytes: 60000 });
	});

	it("keeps a transport copy charged after its caller releases the staged frame", () => {
		const publishes = window({ maxCount: 1, maxBytes: 65536 });
		const frame = publishes.stage(40000);
		publishes.transport(20000, frame);

		frame.release();

		expect(publishes.snapshot()).toEqual({ count: 1, bytes: 20000 });
	});

	it("refuses a new publish while a transport copy holds the only slot", () => {
		const publishes = window({ maxCount: 1, maxBytes: 65536 });
		const frame = publishes.stage(40000);
		publishes.transport(20000, frame);
		frame.release();

		expect(() => publishes.transport(1)).toThrow(refusal("capacity"));
	});

	it("frees the window once both the staged frame and its copy are released", () => {
		const publishes = window({ maxCount: 1, maxBytes: 65536 });
		const frame = publishes.stage(40000);
		const copy = publishes.transport(20000, frame);

		frame.release();
		copy.release();

		expect(publishes.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it("refuses a copy that would exceed the combined byte budget", () => {
		const publishes = window({ maxBytes: 65536 });
		const frame = publishes.stage(40000);

		expect(() => publishes.transport(30000, frame)).toThrow(
			refusal("capacity"),
		);
	});

	it("leaves the staged charge in place after refusing a copy", () => {
		const publishes = window({ maxBytes: 65536 });
		const frame = publishes.stage(40000);

		expect(() => publishes.transport(30000, frame)).toThrow(
			refusal("capacity"),
		);

		expect(publishes.snapshot()).toEqual({ count: 1, bytes: 40000 });
	});

	it("refuses a frame another window staged", () => {
		const frame = window().stage(1);

		expect(() => window().transport(1, frame)).toThrow(refusal("reservation"));
	});

	it("refuses a second handoff of one staged frame", () => {
		const publishes = window();
		const frame = publishes.stage(1);
		publishes.transport(1, frame);

		expect(() => publishes.transport(1, frame)).toThrow(refusal("reservation"));
	});

	it("releases a staged frame once however often it is released", () => {
		const publishes = window();
		const frame = publishes.stage(1);
		const copy = publishes.transport(1, frame);

		frame.release();
		frame.release();
		copy.release();

		expect(publishes.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it("carries the staged deadline to the transport copy", () => {
		const clock = new FakeClock();
		const publishes = window({ timeoutMs: 100 }, clock);
		clock.advance(10);
		const frame = publishes.stage(1);
		clock.advance(99.5);

		const copy = publishes.transport(1, frame);

		expect({
			deadline: copy.deadline,
			remainingMs: copy.remainingMs(),
		}).toEqual({ deadline: 110, remainingMs: 1 });
	});

	it("refuses to hand a staged frame to transport once its deadline passes", () => {
		const clock = new FakeClock();
		const publishes = window({ timeoutMs: 100 }, clock);
		const frame = publishes.stage(1);

		clock.advance(100);

		expect(() => publishes.transport(1, frame)).toThrow(refusal("deadline"));
	});

	it("measures the deadline on monotonic time when the wall clock steps back", () => {
		const clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		const publishes = window({ timeoutMs: 100 }, clock);
		const frame = publishes.stage(1);
		clock.set(new Date("2026-06-18T11:00:00.000Z"));

		clock.advance(100);

		expect(() => publishes.transport(1, frame)).toThrow(refusal("deadline"));
	});

	it("reports no time left once the deadline passes", () => {
		const clock = new FakeClock();
		const publishes = window({ timeoutMs: 100 }, clock);
		const copy = publishes.transport(1);

		clock.advance(101);

		expect(copy.remainingMs()).toBe(0);
	});
});
