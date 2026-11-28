import assert from "node:assert/strict";
import {
	Envelope,
	type EventHandler,
	EventId,
	Flume,
	JsonCodec,
	SystemClock,
	Topic,
	type TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import { eventually } from "./local-broker-lab";
import {
	type Endpoints,
	type Generation,
	generationReclaim,
	type Position,
} from "./redis-generation-domain";
import type { HostEffects } from "./redis-generation-effects";

export function jobFrame(job: string, value = job) {
	return Buffer.from(
		new Envelope({
			id: new EventId({ producer: "orders", value }),
			dispatchedAt: new Date(123456789),
			payload: new JsonCodec().encode(job),
		}).toBytes(),
	);
}

function worker(
	servers: Endpoints,
	manifest: TopologyManifest,
	position: Position,
	generation: Generation,
	name: string,
	handler: EventHandler,
) {
	const broker = new RedisStreamsBroker({
		manifest,
		registration: position.receipt,
		redis: servers.redis("primary", servers.identities[generation].runtime),
		reclaim: generationReclaim,
		readCount: 1,
		readTimeout: 50,
		consumerName: name,
	});
	const probe = new FakeProbe();
	const app = new Flume({
		broker,
		namespace: "billing",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	const observation = app.on(
		manifest.member(new Topic("orders"), { name: "billing" }),
		handler,
	);
	return { app, broker, probe, observation };
}

export function heldWorker(
	servers: Endpoints,
	manifest: TopologyManifest,
	position: Position,
	generation: Generation,
	name: string,
	job: string,
) {
	const barrier = Promise.withResolvers<void>();
	let inside = false,
		calls = 0;
	const session = worker(servers, manifest, position, generation, name, {
		async handle(event) {
			assert.equal(event.payload, job);
			assert.equal(event.id, Envelope.parse(jobFrame(job)).id.key());
			assert.equal(event.deliveryCount, 1);
			calls++;
			inside = true;
			try {
				await barrier.promise;
			} finally {
				inside = false;
			}
		},
	});
	return {
		get inside() {
			return inside;
		},
		async start() {
			await session.broker.connect();
			await session.app.start();
			await eventually(async () => {
				assert.equal(calls, 1);
				assert.ok(inside);
			});
		},
		async finishFenced() {
			assert.ok(inside);
			barrier.resolve();
			await eventually(async () => {
				assert.equal(session.probe.ackFailedCalls.length, 1);
				assert.equal(session.probe.ackFailedCalls[0].msg.id, "2-0");
				assert.equal(session.probe.processedCalls.length, 0);
				assert.equal(
					session.probe.ackFailedCalls[0].error.name,
					"SettlementUnconfirmedError",
				);
				assert.equal(inside, false);
			});
			return session.probe.ackFailedCalls[0].error.name;
		},
		async close() {
			barrier.resolve();
			try {
				await session.app.stop();
			} finally {
				await session.broker.close();
			}
		},
	};
}

export async function returningWorkerRefused(
	servers: Endpoints,
	manifest: TopologyManifest,
	position: Position,
) {
	let calls = 0;
	const session = worker(servers, manifest, position, "blue", "returning-old", {
		async handle() {
			calls++;
		},
	});
	try {
		await assert.rejects(session.broker.connect());
		const terminal = session.broker.lifetime.state;
		assert.equal(terminal.status, "terminal");
		assert.equal(terminal.reason, "refused");
		await assert.rejects(session.app.start());
		assert.equal(calls, 0);
	} finally {
		try {
			await session.app.stop();
		} finally {
			await session.broker.close();
		}
	}
}

export async function recoverSuccessor(
	servers: Endpoints,
	manifest: TopologyManifest,
	position: Position,
	effects: HostEffects,
) {
	const calls: number[] = [];
	const session = worker(
		servers,
		manifest,
		position,
		"green",
		"restored-worker",
		{
			async handle(event) {
				assert.equal(event.id, Envelope.parse(jobFrame("successor")).id.key());
				assert.equal(event.payload, "successor");
				assert.equal(event.dispatchedAt.getTime(), 123456789);
				assert.equal(
					effects.commit(
						position.scope,
						"2-0",
						"successor",
						jobFrame("successor"),
					),
					0,
					"redelivery must reuse the durable effect",
				);
				calls.push(event.deliveryCount);
			},
		},
	);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => session.broker.close());
	await session.broker.connect();
	cleanup.defer(() => session.app.stop());
	await session.app.start();
	await eventually(async () => {
		assert.deepEqual(calls, [2]);
		assert.equal(session.probe.processedCalls.length, 1);
		assert.equal(session.probe.processedCalls[0].msg.id, "2-0");
		assert.equal(
			(
				await servers.run("primary", (c) =>
					c.xPending(position.stream, position.group),
				)
			).pending,
			0,
		);
	});
	return calls[0];
}
