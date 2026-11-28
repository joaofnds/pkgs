import { describe, expect, it } from "bun:test";
import { PublishAdmissionError, PublishWindow } from "../index";

describe(PublishWindow, () => {
	it("keeps a transport copy charged after its caller releases the staged frame", () => {
		const window = new PublishWindow({ maxCount: 1, maxBytes: 65536 });
		const frame = window.stage(40000);
		const written = window.transport(20000, frame);
		expect(window.snapshot()).toEqual({ count: 1, bytes: 60000 });

		frame.release();
		expect(() => window.transport(1)).toThrow(PublishAdmissionError);
		expect(window.snapshot()).toEqual({ count: 1, bytes: 20000 });

		written.release();
		expect(window.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it("refuses a copy that would exceed the combined byte budget", () => {
		const window = new PublishWindow({ maxBytes: 65536 });
		const frame = window.stage(40000);
		expect(() => window.transport(30000, frame)).toThrow(PublishAdmissionError);
		expect(window.snapshot()).toEqual({ count: 1, bytes: 40000 });
		frame.release();
	});

	it("rejects a second or foreign handoff and keeps release idempotent", () => {
		const window = new PublishWindow();
		const frame = window.stage(1);
		expect(() => new PublishWindow().transport(1, frame)).toThrow(
			PublishAdmissionError,
		);
		const copy = window.transport(1, frame);
		expect(() => window.transport(1, frame)).toThrow(PublishAdmissionError);
		frame.release();
		frame.release();
		copy.release();
		expect(window.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it("carries the original absolute deadline through encoding and transport", () => {
		let now = 10;
		const window = new PublishWindow({ timeoutMs: 100 }, () => now);
		const frame = window.stage(1);
		now = 109.5;
		const copy = window.transport(1, frame);
		expect(copy.remainingMs()).toBe(1);
		expect(copy.deadline).toBe(110);
		now = 111;
		expect(copy.remainingMs()).toBe(0);
		copy.release();
		frame.release();
	});
});
