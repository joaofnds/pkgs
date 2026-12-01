import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
	AckPolicy,
	type Consumer,
	JetStreamError,
	type JetStreamManager,
	type JsMsg,
	jetstream,
	jetstreamManager,
	StorageType,
} from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { natsAdmin } from "../benchmark/bench-endpoints";
import { latencySummary } from "../benchmark/bench-report";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";
import {
	environment,
	natsStorage,
	qualifiedNatsStore,
} from "./workload-environment";
import { Inputs, type Kind, payload, workloads } from "./workload-inputs";

type Mode = "ack" | "ackAck";
const warmupMs = 15_000;
const sampleMs = 60_000;
const windows: readonly Mode[] = [
	"ack",
	"ackAck",
	"ackAck",
	"ack",
	"ack",
	"ackAck",
];
const slots = 4;
const seed = 370067;
const fleets = {
	jobs: { subscriptions: 1, replicas: 4 },
	events: { subscriptions: 2, replicas: 2 },
} as const;
const decoder = new TextDecoder();

interface Settlement {
	readonly id: number;
	readonly settledAt: number;
	readonly ackMicros: number;
	readonly redelivered: boolean;
}

class Ledger {
	readonly settlements: Settlement[] = [];
	private readonly ids = new Set<number>();
	add(settlement: Settlement) {
		this.settlements.push(settlement);
		this.ids.add(settlement.id);
	}
	settledAll(total: number) {
		return this.ids.size === total;
	}
}

class Schedule {
	readonly warmup: number;
	readonly perWindow: number;
	readonly total: number;
	constructor(readonly rate: number) {
		this.warmup = (rate * warmupMs) / 1000;
		this.perWindow = (rate * sampleMs) / 1000;
		this.total = this.warmup + this.perWindow * windows.length;
	}
	window(id: number) {
		return Math.floor((id - 1 - this.warmup) / this.perWindow);
	}
	mode(id: number): Mode {
		if (id <= this.warmup) return id % 2 ? "ack" : "ackAck";
		return windows[this.window(id)];
	}
}

function ordinal(data: Uint8Array) {
	const head = decoder.decode(data.subarray(0, 16));
	return Number(head.slice(1, head.indexOf("|")));
}

async function settle(message: JsMsg, mode: Mode) {
	const start = performance.now();
	if (mode === "ack") message.ack();
	else
		assert.equal(
			await message.ackAck({ timeout: 5000 }),
			true,
			"the server confirms the ack",
		);

	return (performance.now() - start) * 1000;
}

async function handle(
	message: JsMsg,
	inputs: Inputs,
	schedule: Schedule,
): Promise<Settlement> {
	const id = ordinal(message.data);
	await delay(inputs.at(id).ms);

	const ackMicros = await settle(message, schedule.mode(id));
	return {
		id,
		settledAt: performance.now(),
		ackMicros,
		redelivered: message.redelivered,
	};
}

async function serve(
	consumer: Consumer,
	inputs: Inputs,
	schedule: Schedule,
	ledger: Ledger,
) {
	let free = slots;
	let freed = () => {};
	let failure: unknown;
	let missedHeartbeats = 0;
	const running = new Set<Promise<void>>();

	while (!ledger.settledAll(schedule.total)) {
		if (failure) throw failure;

		if (free === 0) {
			await new Promise<void>((resolve) => {
				freed = resolve;
			});
			continue;
		}
		try {
			const batch = await consumer.fetch({
				max_messages: free,
				expires: 1000,
				idle_heartbeat: 500,
			});
			for await (const message of batch) {
				free--;
				const task = handle(message, inputs, schedule)
					.then((settlement) => {
						ledger.add(settlement);
					})
					.catch((cause) => {
						failure ??= cause;
					})
					.finally(() => {
						free++;
						running.delete(task);
						freed();
					});
				running.add(task);
			}
		} catch (cause) {
			if (
				!(cause instanceof JetStreamError) ||
				cause.message !== "heartbeats missed"
			)
				throw cause;
			missedHeartbeats++;
		}
	}
	await Promise.all(running);

	return missedHeartbeats;
}

async function offer(
	nc: NatsConnection,
	subject: string,
	inputs: Inputs,
	schedule: Schedule,
	start: number,
) {
	const js = jetstream(nc);
	const publishedAt = new Float64Array(schedule.total + 1);
	const confirmedAt = new Float64Array(schedule.total + 1);
	const confirms: Promise<unknown>[] = [];
	let failure: unknown;
	let maxLagMs = 0;

	for (let id = 1; id <= schedule.total; id++) {
		if (failure) throw failure;

		const due = start + ((id - 1) * 1000) / schedule.rate;
		const wait = due - performance.now();
		if (wait > 0) await delay(wait);

		publishedAt[id] = performance.now();
		maxLagMs = Math.max(maxLagMs, publishedAt[id] - due);
		confirms.push(
			js
				.publish(subject, payload(id, inputs.at(id).bytes))
				.then(() => {
					confirmedAt[id] = performance.now();
				})
				.catch((cause) => {
					failure ??= new Error(
						`offer ${id} published ${((publishedAt[id] - start) / 1000).toFixed(1)} s in`,
						{ cause },
					);
				}),
		);
	}
	await Promise.all(confirms);
	if (failure) throw failure;

	return { publishedAt, confirmedAt, maxLagMs };
}

async function floors(
	manager: JetStreamManager,
	stream: string,
	durables: string[],
) {
	const [streamInfo, ...infos] = await Promise.all([
		manager.streams.info(stream),
		...durables.map((durable) => manager.consumers.info(stream, durable)),
	]);
	return {
		at: performance.now(),
		leaders: [streamInfo, ...infos].map((info) => info.cluster?.leader),
		floor: infos.reduce((sum, info) => sum + info.ack_floor.stream_seq, 0),
	};
}

async function markWindows(
	manager: JetStreamManager,
	stream: string,
	durables: string[],
	start: number,
	signal: AbortSignal,
) {
	const marks = [];

	for (let k = 0; k <= windows.length; k++) {
		const wait = start + warmupMs + k * sampleMs - performance.now();
		if (wait > 0) await delay(wait, undefined, { signal });

		const mark = await floors(manager, stream, durables);
		console.error(
			JSON.stringify({ type: "ack-cost-mark", window: k, ...mark }),
		);
		marks.push(mark);
	}

	return marks;
}

async function drained(
	manager: JetStreamManager,
	stream: string,
	durables: string[],
	total: number,
) {
	return eventually(async () => {
		const state = (await manager.streams.info(stream)).state;
		assert.equal(state.messages, total, "each offer stored once");

		const infos = await Promise.all(
			durables.map((durable) => manager.consumers.info(stream, durable)),
		);
		for (const info of infos) {
			assert.equal(info.ack_floor.stream_seq, total, "every offer settled");
			assert.equal(info.num_ack_pending, 0);
			assert.equal(info.num_pending, 0);
		}

		return infos.map((info) => ({
			durable: info.name,
			ackFloor: info.ack_floor.stream_seq,
		}));
	});
}

async function provision(manager: JetStreamManager, kind: Kind) {
	const stream = `ACKCOST_${kind.toUpperCase()}`;
	const subject = `ackcost.${kind}`;
	const durables = Array.from(
		{ length: fleets[kind].subscriptions },
		(_, i) => `subscription-${i}`,
	);

	await eventually(() =>
		manager.streams.add({
			name: stream,
			subjects: [subject],
			num_replicas: 3,
			storage: StorageType.File,
		}),
	);
	for (const durable of durables)
		await eventually(() =>
			manager.consumers.add(stream, {
				durable_name: durable,
				ack_policy: AckPolicy.Explicit,
				num_replicas: 3,
				max_ack_pending: 1000,
				max_waiting: 512,
			}),
		);
	for (const durable of durables)
		await eventually(async () => {
			const info = await manager.consumers.info(stream, durable);
			assert.ok(info.cluster?.leader, "the durable has a leader");
		});

	return { stream, subject, durables };
}

function report(
	schedule: Schedule,
	subscriptions: number,
	offered: Awaited<ReturnType<typeof offer>>,
	settled: Settlement[],
	marks: Awaited<ReturnType<typeof floors>>[],
) {
	const { publishedAt, confirmedAt } = offered;

	return windows.map((mode, k) => {
		const inWindow = settled.filter(
			(settlement) =>
				settlement.id > schedule.warmup && schedule.window(settlement.id) === k,
		);
		const first = inWindow.filter((settlement) => !settlement.redelivered);
		const offers = Array.from(
			{ length: schedule.perWindow },
			(_, i) => schedule.warmup + k * schedule.perWindow + i + 1,
		);
		const seconds = (marks[k + 1].at - marks[k].at) / 1000;

		return {
			mode,
			offeredEffectsPerSecond: schedule.rate * subscriptions,
			settledEffectsPerSecond: (marks[k + 1].floor - marks[k].floor) / seconds,
			redeliveredSettlements: inWindow.length - first.length,
			leaderChanges: marks[k + 1].leaders.filter(
				(leader, i) => leader !== marks[k].leaders[i],
			).length,
			publishMs: latencySummary(
				offers.map((id) => confirmedAt[id] - publishedAt[id]),
			),
			ackMicros: latencySummary(first.map((s) => s.ackMicros)),
			endToEndMs: latencySummary(
				first.map((s) => s.settledAt - publishedAt[s.id]),
			),
		};
	});
}

async function measure(kind: Kind) {
	const fleet = fleets[kind];
	const schedule = new Schedule(workloads[kind].rate);
	const admin = await connect({ ...natsAdmin, timeout: 2000 });
	const workers = await Promise.all(
		Array.from({ length: fleet.subscriptions * fleet.replicas }, () =>
			connect({ ...natsAdmin, timeout: 2000 }),
		),
	);
	const marking = new AbortController();

	try {
		const manager = await eventually(() =>
			jetstreamManager(admin, { timeout: 2000 }),
		);
		const { stream, subject, durables } = await provision(manager, kind);
		const ledgers = durables.map(() => new Ledger());
		const start = performance.now() + 500;

		const [offered, marks, ...missed] = await Promise.all([
			offer(admin, subject, new Inputs(kind, seed), schedule, start),
			markWindows(manager, stream, durables, start, marking.signal),
			...workers.map(async (nc, i) =>
				serve(
					await jetstream(nc).consumers.get(
						stream,
						durables[i % durables.length],
					),
					new Inputs(kind, seed),
					schedule,
					ledgers[i % durables.length],
				),
			),
		]);
		const final = await drained(manager, stream, durables, schedule.total);
		await manager.streams.delete(stream);

		return {
			version: admin.info?.version,
			pacing: { maxLagMs: offered.maxLagMs },
			missedHeartbeats: missed,
			windows: report(
				schedule,
				fleet.subscriptions,
				offered,
				ledgers.flatMap((ledger) => ledger.settlements),
				marks,
			),
			final,
		};
	} finally {
		marking.abort();
		await Promise.all([admin, ...workers].map((nc) => nc.close()));
	}
}

async function main() {
	assert.equal(
		process.env.FLUME_WORKLOAD_PROFILE,
		"replicated",
		"the ack cost is judged on the qualified profile",
	);

	const kind = process.env.FLUME_WORKLOAD_KIND;
	assert.ok(kind === "jobs" || kind === "events", "FLUME_WORKLOAD_KIND");
	const storage = await natsStorage();
	for (const store of Object.values(storage))
		assert.deepEqual(
			store,
			qualifiedNatsStore,
			"each JetStream store on tmpfs",
		);

	const result = await measure(kind);
	console.log(
		JSON.stringify({
			type: "ack-cost",
			identity: { ...environment([]), profile: "replicated", storage },
			kind,
			seed,
			fleet: { ...fleets[kind], slots },
			warmupMs,
			sampleMs,
			...result,
		}),
	);
}

void main().catch(reportFailure);
