import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock } from "../testing/fake-clock";
import { ServerClock } from "./server-clock";

describe(ServerClock, () => {
	let clock: FakeClock;
	let serverMs: number;
	let serverClock: ServerClock;

	beforeEach(() => {
		clock = new FakeClock(new Date(4_000));
		serverMs = 10_000;
		serverClock = new ServerClock({ serverTime: async () => serverMs }, clock);
	});

	it("reads the instance's clock before its first sample", () => {
		expect(serverClock.agoMs(0)).toBe(4_000);
	});

	it("runs ahead of the instance's clock by the offset of its last sample", async () => {
		await serverClock.sample();
		clock.advance(500);

		expect(serverClock.agoMs(0)).toBe(10_500);
	});

	it("takes the offset of a later sample in place of the earlier one", async () => {
		await serverClock.sample();
		serverMs = 3_000;

		await serverClock.sample();

		expect(serverClock.agoMs(0)).toBe(3_000);
	});

	it("tells the server's time a while ago", async () => {
		await serverClock.sample();

		expect(serverClock.agoMs(4_000)).toBe(6_000);
	});

	it("tells how long the server's clock has left until a time", async () => {
		await serverClock.sample();

		expect(serverClock.remainingMs(12_500)).toBe(2_500);
	});

	describe("when the instance's clock is set back", () => {
		it("keeps the server's time", async () => {
			await serverClock.sample();
			clock.set(new Date(1_000));

			expect(serverClock.agoMs(0)).toBe(10_000);
		});
	});
});
