const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { setTimeout: wait } = require("node:timers/promises");
const {
	Flume,
	JsonCodec,
	LoggingProbe,
	PermanentFailure,
	SystemClock,
	TopologyManifest,
} = require("@joaofnds/flume");

async function run(deployment) {
	const manifest = new TopologyManifest(deployment.declaration);
	const { topic, subscriptions } = manifest.topics[0];
	for (const member of subscriptions) {
		assert.equal(
			member.execution.handlerDeadlineMs,
			subscriptions.length > 1 ? 3000 : 10000,
		);
		assert.equal(member.execution.source.handlerDeadlineMs, "default");
		assert.equal(member.execution.slots, 4);
	}
	let broker;
	if (deployment.system === "redis") {
		const {
			RedisStreamsBroker,
			LoggingBrokerProbe,
		} = require("@joaofnds/flume-redis");
		broker = new RedisStreamsBroker(
			{
				manifest,
				registration: deployment.registration,
				redis: { url: deployment.runtimeUrl },
			},
			new LoggingBrokerProbe({
				info() {},
				warn: console.warn,
				error: console.error,
			}),
		);
	} else {
		const { NatsTopology, NatsStreamsBroker } = require("@joaofnds/flume-nats");
		const topology = new NatsTopology(
			manifest,
			deployment.registration,
			deployment.profile,
		);
		broker = new NatsStreamsBroker({ topology, nats: deployment.runtime });
	}
	if (deployment.lostReply) {
		const app = new Flume({
			namespace: "orders",
			broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new LoggingProbe({ info() {}, warn() {}, error() {} }),
		});
		await broker.connect();
		try {
			await assert.rejects(
				app.emit(topic.name, deployment.lostReply),
				(error) => error.outcome === "unknown",
			);
			console.log(
				JSON.stringify({
					node: process.version,
					adapter: deployment.system,
					publish: "unknown",
				}),
			);
		} finally {
			await broker.close();
		}
		return;
	}
	const settled = [],
		parked = [],
		calls = [];
	const probe = new LoggingProbe({ info() {}, warn() {}, error() {} });
	probe.processed = (sub, msg) => settled.push([sub.name, msg.deliveryCount]);
	probe.deadLettered = (sub, msg) => parked.push([sub.name, msg.deliveryCount]);
	const app = new Flume({
		namespace: "orders",
		broker,
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	for (const member of subscriptions) {
		app.on(member, {
			async handle(event) {
				calls.push([member.name, event.payload, event.id]);
				if (event.payload === "invalid")
					throw new PermanentFailure("closed order");
			},
		});
	}
	await broker.connect();
	try {
		await app.start();
		await app.emit(topic.name, "accepted");
		await app.emit(topic.name, "invalid");
		const deadline = performance.now() + 25000;
		while (
			settled.length < subscriptions.length ||
			parked.length < subscriptions.length
		) {
			assert.ok(
				performance.now() < deadline,
				`timed out waiting for confirmed settlement and parking (handler calls ${calls.length}, settled ${settled.length}, parked ${parked.length})`,
			);
			await wait(25);
		}
		assert.equal(calls.length, subscriptions.length * 2);
		for (const member of subscriptions) {
			assert.deepEqual(
				calls
					.filter(([name]) => name === member.name)
					.map(([, payload]) => payload)
					.sort(),
				["accepted", "invalid"],
			);
			assert.deepEqual(
				settled.filter(([name]) => name === member.name),
				[[member.name, 1]],
			);
			assert.deepEqual(
				parked.filter(([name]) => name === member.name),
				[[member.name, 1]],
			);
		}
		console.log(
			JSON.stringify({
				node: process.version,
				adapter: deployment.system,
				effects: settled.length,
				parked: parked.length,
			}),
		);
	} finally {
		try {
			await app.stop();
		} finally {
			await broker.close();
		}
	}
}

run(JSON.parse(readFileSync(0, "utf8"))).catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
