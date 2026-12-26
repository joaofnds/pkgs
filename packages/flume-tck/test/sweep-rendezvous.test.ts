import { beforeEach, describe, expect, it } from "bun:test";

import { Topic } from "@joaofnds/flume";
import { nextTurn } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { Collector } from "../src/collector";
import { SweepRendezvous } from "../src/sweep-rendezvous";
import { ConditionWait } from "../src/wait";
import { recordedSweeper } from "./recorded-sweeper";
import { windowSweep } from "./window-sweep";

const orders = new Topic("orders");

describe(SweepRendezvous, () => {
	let started: string[];
	let rendezvous: SweepRendezvous;
	let first: Broker;
	let second: Broker;

	beforeEach(async () => {
		const clock = new FakeClock();
		const server = new FakeServer({ clock });

		started = [];
		rendezvous = new SweepRendezvous(
			2,
			new Collector(new ConditionWait(clock, 1_000)),
		);
		first = rendezvous.broker(
			await recordedSweeper(server, { id: "a", clock, started }),
		);
		second = rendezvous.broker(
			await recordedSweeper(server, { id: "b", clock, started }),
		);
	});

	it("holds a sweep until every instance reaches one, then runs them together", async () => {
		const firstSweep = first.retention.sweep(windowSweep(orders));
		await nextTurn();
		const alone = Array.from(started);

		await Promise.all([
			firstSweep,
			second.retention.sweep(windowSweep(orders)),
		]);

		expect({
			alone,
			started: started.toSorted(),
			rounds: rendezvous.finished.items,
		}).toEqual({
			alone: [],
			started: ["a", "b"],
			rounds: [1],
		});
	});

	it("lets a sweep whose period passes while it waits leave without sweeping, and counts it out of the round", async () => {
		const period = new AbortController();
		const leaving = first.retention.sweep(windowSweep(orders, period.signal));

		period.abort();
		await leaving;
		const secondSweep = second.retention.sweep(windowSweep(orders));
		await nextTurn();
		const waiting = Array.from(started);
		await Promise.all([
			secondSweep,
			first.retention.sweep(windowSweep(orders)),
		]);

		expect({
			waiting,
			started: started.toSorted(),
			rounds: rendezvous.finished.items,
		}).toEqual({
			waiting: [],
			started: ["a", "b"],
			rounds: [1],
		});
	});
});
