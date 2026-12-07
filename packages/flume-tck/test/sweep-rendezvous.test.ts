import { beforeEach, describe, expect, it } from "bun:test";
import { Broker, SystemClock, Topic, TopicSweep } from "@joaofnds/flume";
import { FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { Collector } from "../src/collector";
import { RetentionAlteredBroker } from "../src/retention-altered-broker";
import { SweepRendezvous } from "../src/sweep-rendezvous";
import { ConditionWait } from "../src/wait";

const orders = new Topic("orders");

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function sweepOf(signal = new AbortController().signal): TopicSweep {
	return {
		topic: orders,
		strategy: "window",
		cutoffMs: 0,
		periodMs: 1_000,
		signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
	};
}

describe("SweepRendezvous", () => {
	let server: FakeServer;
	let started: string[];
	let rendezvous: SweepRendezvous;

	beforeEach(() => {
		const clock = new SystemClock();
		server = new FakeServer({ clock });
		started = [];
		rendezvous = new SweepRendezvous(
			2,
			new Collector(new ConditionWait(clock, 1_000)),
		);
	});

	async function instance(id: string): Promise<Broker> {
		const fake = server.connect({
			id,
			clock: new SystemClock(),
			random: new FakeRandom(),
		});
		await fake.connect(new AbortController().signal);
		const recording = new RetentionAlteredBroker(fake, (retention) => ({
			sweep: (sweep) => {
				started.push(id);
				return retention.sweep(sweep);
			},
			gaps: (topic) => retention.gaps(topic),
			backlog: (topic) => retention.backlog(topic),
			lost: (subscription, resource) => retention.lost(subscription, resource),
			observePositions: (topic) => retention.observePositions(topic),
			deleteInstancePosition: (position) =>
				retention.deleteInstancePosition(position),
		}));
		return rendezvous.broker(recording);
	}

	it("holds a sweep until every instance reaches one, then runs them together", async () => {
		const [first, second] = [await instance("a"), await instance("b")];

		const firstSweep = first.retention.sweep(sweepOf());
		await nextTurn();
		const alone = [...started];
		await Promise.all([firstSweep, second.retention.sweep(sweepOf())]);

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
		const [first, second] = [await instance("a"), await instance("b")];
		const period = new AbortController();
		const leaving = first.retention.sweep(sweepOf(period.signal));

		period.abort();
		await leaving;
		const secondSweep = second.retention.sweep(sweepOf());
		await nextTurn();
		const waiting = [...started];
		await Promise.all([secondSweep, first.retention.sweep(sweepOf())]);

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
