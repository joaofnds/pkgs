import { describe, expect, it } from "bun:test";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { DeliveryGapWatcher } from "./delivery-gap-watcher";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const STREAM = "flume-orders";
const DURABLE = "orders__audit__host-a";
const REFUSED = new Error("permission denied");

class ScriptedStreamFloor {
	private readonly answers: (number | Error)[];

	constructor(...answers: [number | Error, ...(number | Error)[]]) {
		this.answers = answers;
	}

	read = async (): Promise<number> => {
		const answer =
			this.answers.length > 1 ? this.answers.shift() : this.answers[0];
		if (answer instanceof Error) throw answer;

		return answer ?? 0;
	};
}

function untilAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
}

function held() {
	const entered = Promise.withResolvers<void>();
	const wait = (signal: AbortSignal): Promise<never> => {
		entered.resolve();
		return untilAborted(signal);
	};
	return { entered: entered.promise, wait };
}

function gated() {
	const entered = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	const wait = async (): Promise<void> => {
		entered.resolve();
		await opened.promise;
	};
	return { entered: entered.promise, wait, release: () => opened.resolve() };
}

function refusedThenHeld(floor: number) {
	const retried = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let reads = 0;
	const read = async (): Promise<number> => {
		reads++;
		if (reads === 1) throw new BrokerNotConnectedError();

		retried.resolve();
		await released.promise;
		return floor;
	};
	return { read, retried: retried.promise, release: () => released.resolve() };
}

function watch(options: {
	delivered?: number;
	attempts?: number;
	floor: (signal: AbortSignal) => Promise<number>;
	pause?: (signal: AbortSignal) => Promise<void>;
}) {
	const probe = new RecordingBrokerProbe();
	const watcher = new DeliveryGapWatcher({
		stream: STREAM,
		durable: DURABLE,
		delivered: options.delivered ?? 4,
		attempts: options.attempts ?? 3,
		floor: options.floor,
		pause: options.pause ?? (async () => {}),
		report: (gap) => probe.deliveryGap(gap),
	});
	return { watcher, gaps: probe.deliveryGaps };
}

describe(DeliveryGapWatcher, () => {
	it("reports nothing for consecutive first deliveries", async () => {
		const { watcher, gaps } = watch({ floor: new ScriptedStreamFloor(9).read });

		await watcher.observe(5);
		await watcher.observe(6);

		expect(gaps).toEqual([]);
	});

	it("counts the skipped sequences the stream no longer holds", async () => {
		const { watcher, gaps } = watch({ floor: new ScriptedStreamFloor(8).read });

		await watcher.observe(8);

		expect(gaps).toEqual([
			{ stream: STREAM, durable: DURABLE, after: 4, through: 8, missed: 3 },
		]);
	});

	it("reports nothing when the skipped sequences are still in the stream", async () => {
		const { watcher, gaps } = watch({ floor: new ScriptedStreamFloor(1).read });

		await watcher.observe(8);

		expect(gaps).toEqual([]);
	});

	it("counts only the skipped sequences below the stream's first sequence", async () => {
		const { watcher, gaps } = watch({ floor: new ScriptedStreamFloor(6).read });

		await watcher.observe(8);

		expect(gaps).toEqual([
			{ stream: STREAM, durable: DURABLE, after: 4, through: 8, missed: 1 },
		]);
	});

	it("keeps the highest delivered sequence when an older one arrives", async () => {
		const { watcher, gaps } = watch({
			floor: new ScriptedStreamFloor(10).read,
		});

		await watcher.observe(9);
		await watcher.observe(7);
		await watcher.observe(10);

		expect(gaps).toEqual([
			{ stream: STREAM, durable: DURABLE, after: 4, through: 9, missed: 4 },
		]);
	});

	it("retries a refused read the connection can recover from", async () => {
		const { watcher, gaps } = watch({
			attempts: 3,
			floor: new ScriptedStreamFloor(
				new BrokerNotConnectedError(),
				new BrokerNotConnectedError(),
				1,
			).read,
		});

		await watcher.observe(8);

		expect(gaps).toEqual([]);
	});

	describe("when a read waits out a retry", () => {
		it("reports an unknown count for skipped sequences the stream no longer holds", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(new BrokerNotConnectedError(), 8).read,
			});

			await watcher.observe(8);

			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
			]);
		});

		it("reports an unknown count for a window that opened during the wait", async () => {
			const pause = gated();
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(new BrokerNotConnectedError(), 12).read,
				pause: pause.wait,
			});
			void watcher.observe(8);
			await pause.entered;
			const checked = watcher.observe(12);

			pause.release();

			await checked;
			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
				{
					stream: STREAM,
					durable: DURABLE,
					after: 8,
					through: 12,
					missed: "unknown",
				},
			]);
		});

		it("counts a window that opened after the wait", async () => {
			const read = refusedThenHeld(12);
			const { watcher, gaps } = watch({ floor: read.read });
			void watcher.observe(8);
			await read.retried;
			const checked = watcher.observe(12);

			read.release();

			await checked;
			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
				{ stream: STREAM, durable: DURABLE, after: 8, through: 12, missed: 3 },
			]);
		});
	});

	describe("when the stream cannot be read", () => {
		it("reports an unknown count for a refusal that retrying cannot fix", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(REFUSED, 8).read,
			});

			await watcher.observe(8);

			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
			]);
		});

		it("reports an unknown count once its attempts are spent", async () => {
			const { watcher, gaps } = watch({
				attempts: 3,
				floor: new ScriptedStreamFloor(
					new BrokerNotConnectedError(),
					new BrokerNotConnectedError(),
					new BrokerNotConnectedError(),
					8,
				).read,
			});

			await watcher.observe(8);

			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
			]);
		});
	});

	describe("stop", () => {
		it("reports the sequences purged after the last delivery", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(9).read,
			});
			await watcher.observe(5);

			await watcher.stop();

			expect(gaps).toEqual([
				{ stream: STREAM, durable: DURABLE, after: 5, through: 9, missed: 3 },
			]);
		});

		it("reports nothing when nothing after the last delivery was purged", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(6).read,
			});
			await watcher.observe(5);

			await watcher.stop();

			expect(gaps).toEqual([]);
		});

		it("reports nothing when the stream cannot be read", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(REFUSED).read,
			});
			await watcher.observe(5);

			await watcher.stop();

			expect(gaps).toEqual([]);
		});

		it("gives up a pending retry with an unknown count", async () => {
			const pause = held();
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(new BrokerNotConnectedError()).read,
				pause: pause.wait,
			});
			const checked = watcher.observe(8);
			await pause.entered;

			await watcher.stop();

			await checked;
			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
			]);
		});

		it("ignores a delivery observed after it", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(5, 8).read,
			});
			await watcher.stop();

			await watcher.observe(8);

			expect(gaps).toEqual([]);
		});
	});

	describe("end", () => {
		it("abandons a pending read with an unknown count", async () => {
			const read = held();
			const { watcher, gaps } = watch({ floor: read.wait });
			const checked = watcher.observe(8);
			await read.entered;

			watcher.end();

			await checked;
			expect(gaps).toEqual([
				{
					stream: STREAM,
					durable: DURABLE,
					after: 4,
					through: 8,
					missed: "unknown",
				},
			]);
		});

		it("skips the stop check", async () => {
			const { watcher, gaps } = watch({
				floor: new ScriptedStreamFloor(9).read,
			});

			watcher.end();
			await watcher.stop();

			expect(gaps).toEqual([]);
		});
	});
});
