import type { MainToWorker, WorkerToMain } from "./sat-types";

interface CounterEndpoint {
	on(event: "message", listener: (message: WorkerToMain) => void): unknown;
	off(event: "message", listener: (message: WorkerToMain) => void): unknown;
	postMessage(message: MainToWorker): void;
}

type Counter = Extract<WorkerToMain, { type: "snapshot" }>;
type Snapshot = ReadonlyMap<CounterEndpoint, Counter>;

export async function takeSnapshot(
	consumers: readonly CounterEndpoint[],
	round: number,
	failed: Promise<never>,
	timeoutMs = 5000,
): Promise<Snapshot> {
	using cleanup = new DisposableStack();
	const expired = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => expired.reject(new Error(`consumer snapshot ${round} timed out`)),
		timeoutMs,
	);
	cleanup.defer(() => clearTimeout(timer));

	const samples = consumers.map(async (consumer) => {
		const result = Promise.withResolvers<Counter>();
		const observe = (message: WorkerToMain) => {
			if (message.type === "snapshot" && message.round === round)
				result.resolve(message);
		};
		consumer.on("message", observe);
		cleanup.defer(() => consumer.off("message", observe));
		consumer.postMessage({ type: "snapshot", round });
		return [consumer, await result.promise] as const;
	});
	return new Map(
		await Promise.race([Promise.all(samples), expired.promise, failed]),
	);
}

export function confirmedPerSecond(
	before: Snapshot,
	after: Snapshot,
	metric: "processed" | "acknowledged" = "processed",
): number {
	if (before.size !== after.size)
		throw new Error("consumer snapshot membership changed");
	let rate = 0;
	for (const [consumer, start] of before) {
		const end = after.get(consumer);
		if (!end || end.round !== start.round + 1)
			throw new Error("missing consecutive consumer snapshots");
		const elapsedMs = end.timeMs - start.timeMs;
		const confirmed = end[metric] - start[metric];
		if (
			!Number.isFinite(elapsedMs) ||
			elapsedMs <= 0 ||
			!Number.isSafeInteger(confirmed) ||
			confirmed < 0
		)
			throw new Error("invalid consumer counter or clock interval");
		rate += (confirmed * 1000) / elapsedMs;
	}
	if (rate <= 0)
		throw new Error("no confirmed settlements in the measurement window");
	return rate;
}
