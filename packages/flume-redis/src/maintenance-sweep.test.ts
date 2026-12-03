import { describe, expect, it } from "bun:test";
import { MaintenanceSweep } from "./maintenance-sweep";
import { SweepAlreadyStartedError } from "./sweep-already-started-error";
import { FakeTimer } from "./test-support/fake-timer";

const INTERVAL_MS = 1000;

describe("MaintenanceSweep", () => {
	it("does not enter the sweep a second time while the first is in flight", async () => {
		const gate = Promise.withResolvers<void>();
		let entered = 0;
		const sweep = new MaintenanceSweep(
			async () => {
				entered += 1;
				await gate.promise;
			},
			ignoreFailure,
			INTERVAL_MS,
			new FakeTimer(),
		);

		const inFlight = sweep.run();
		await sweep.run();

		expect(entered).toBe(1);
		expect(sweep.skipped).toBe(1);

		gate.resolve();
		await inFlight;
	});

	it("reports a rejected sweep to the reporter", async () => {
		const failure = new Error("sweep failed");
		const reported: unknown[] = [];
		const sweep = new MaintenanceSweep(
			async () => {
				throw failure;
			},
			(error) => reported.push(error),
			INTERVAL_MS,
			new FakeTimer(),
		);

		await sweep.run();

		expect(reported).toEqual([failure]);
	});

	it("joins a failing sweep through its failure report during stop", async () => {
		const gate = Promise.withResolvers<void>();
		const failure = new Error("sweep failed");
		const reported: unknown[] = [];
		const sweep = new MaintenanceSweep(
			() => gate.promise,
			(error) => reported.push(error),
			INTERVAL_MS,
			new FakeTimer(),
		);
		const running = sweep.run();

		const reportedAtStop = sweep.stop().then(() => [...reported]);
		gate.reject(failure);

		await expect(reportedAtStop).resolves.toEqual([failure]);
		await running;
	});

	it("enters the sweep again after a rejection", async () => {
		let entered = 0;
		const sweep = new MaintenanceSweep(
			async () => {
				entered += 1;
				throw new Error("sweep failed");
			},
			ignoreFailure,
			INTERVAL_MS,
			new FakeTimer(),
		);

		await sweep.run();
		await sweep.run();

		expect(entered).toBe(2);
		expect(sweep.skipped).toBe(0);
	});

	it("sweeps once per interval while started", async () => {
		let entered = 0;
		const timer = new FakeTimer();
		const sweep = new MaintenanceSweep(
			async () => {
				entered += 1;
			},
			ignoreFailure,
			INTERVAL_MS,
			timer,
		);
		sweep.start();

		timer.advance(INTERVAL_MS);
		await nextTurn();
		timer.advance(INTERVAL_MS);
		await nextTurn();

		expect(entered).toBe(2);
		await sweep.stop();
	});

	it("stops sweeping once stopped", async () => {
		let entered = 0;
		const timer = new FakeTimer();
		const sweep = new MaintenanceSweep(
			async () => {
				entered += 1;
			},
			ignoreFailure,
			INTERVAL_MS,
			timer,
		);
		sweep.start();
		await sweep.stop();

		timer.advance(INTERVAL_MS * 2);
		await nextTurn();

		expect(entered).toBe(0);
	});

	it("refuses a second start", () => {
		const sweep = idleSweep();
		sweep.start();

		expect(() => sweep.start()).toThrow(SweepAlreadyStartedError);

		sweep.stop();
	});

	it("can be started again after stop", () => {
		const sweep = idleSweep();
		sweep.start();
		sweep.stop();

		expect(() => sweep.start()).not.toThrow();

		sweep.stop();
	});
});

function idleSweep(): MaintenanceSweep {
	return new MaintenanceSweep(
		async () => {},
		ignoreFailure,
		INTERVAL_MS,
		new FakeTimer(),
	);
}

function ignoreFailure(): void {}

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
