import { expect, test } from "bun:test";
import { FakeRecoveryTime } from "../test-support/fake-recovery-time";
import { DeliveryAdmission } from "./delivery-admission";
import { finishHandler } from "./delivery-execution";

const selected = process.env.FLUME_DELIVERY_SEED;
const seeds =
	selected === undefined
		? Array.from({ length: 32 }, (_, i) => i + 1)
		: [Number(selected)];

test.each(seeds)(
	"isolates host entry and settlement under delivery schedule %i",
	async (seed) => {
		if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
			throw new RangeError("FLUME_DELIVERY_SEED must be a uint32");
		let state = seed;
		function choose(n: number) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * n);
		}
		const time = new FakeRecoveryTime();
		const admission = new DeliveryAdmission(time);
		const limits = {
			slots: 1,
			handlerTimeoutMs: 50,
			settlementTimeoutMs: 5000,
			leaseMs: 30000,
			frameBytes: 65536,
		};
		const active = new Set<number>();
		const history: string[] = [];
		const violations: string[] = [];
		const finished = new Set<number>();
		const started = new Set<number>();
		function schedule(
			replica: number,
			attachAt: number,
			holdMs: number,
			closeAt?: number,
		) {
			let closed = false;
			const record = (event: string) =>
				history.push(`${time.now()} worker ${replica} ${event}`);
			time.after(attachAt, () => {
				const binding = admission.bind("jobs", limits);
				record("attached");
				if (closeAt !== undefined)
					time.after(closeAt - attachAt, () => {
						record("closed");
						closed = true;
						binding.close();
					});
				void binding
					.reserve(1)
					.then(async (batch) => {
						try {
							await batch.run(async (execution) => {
								record("entered");
								started.add(replica);
								if (active.size || closed)
									violations.push("overlapping or detached invocation");
								active.add(replica);
								await new Promise<void>((resolve) =>
									time.after(holdMs, resolve),
								);
								finishHandler(execution);
								let settled = false;
								try {
									execution.assertCanSettle();
									settled = true;
								} catch {}
								record(settled ? "settled" : "settlement refused");
								if (settled !== (!closed && holdMs < limits.handlerTimeoutMs))
									violations.push("incorrect settlement authority");
								active.delete(replica);
							});
						} finally {
							batch.release();
						}
					})
					.catch(() => {
						if (!closed) violations.push("live worker lost its reservation");
					})
					.finally(() => {
						binding.close();
						finished.add(replica);
					});
			});
		}
		schedule(0, 0, 48 + choose(5), 45 + choose(9));
		schedule(1, 42 + choose(5), 1 + choose(10), 48 + choose(12));
		schedule(2, 43 + choose(5), 48 + choose(5), 95 + choose(10));
		schedule(3, 45 + choose(8), 2);
		await time.advance(200);
		if (!started.has(0) || !started.has(3))
			violations.push("missing first or surviving host entry");
		if (finished.size !== 4 || active.size || time.pendingTimers)
			violations.push("unfinished schedule");
		expect(
			violations,
			`FLUME_DELIVERY_SEED=${seed}\n${history.join("\n")}`,
		).toEqual([]);
		expect(admission.snapshot()).toEqual({
			members: 0,
			bindings: 0,
			slots: 0,
			bytes: 0,
			waiters: 0,
		});
	},
);
