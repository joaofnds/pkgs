const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const {
	Flume,
	InvalidFlumeConfigurationError,
	JsonCodec,
	LoggingProbe,
	SystemClock,
	TopologyManifest,
} = require("@joaofnds/flume");

async function run(deployment) {
	const manifest = new TopologyManifest(deployment.declaration);
	const {
		topic,
		subscriptions: [member],
	} = manifest.topics[0];
	const redis = deployment.system === "redis";
	function connectWith(transport) {
		if (redis) {
			const { RedisStreamsBroker } = require("@joaofnds/flume-redis");
			return new RedisStreamsBroker({
				manifest,
				registration: deployment.registration,
				reclaim: deployment.reclaim,
				redis: {
					url: deployment.runtimeUrl,
					socket: { reconnectStrategy: false },
				},
				transport,
			});
		}
		const { NatsStreamsBroker, NatsTopology } = require("@joaofnds/flume-nats");
		return new NatsStreamsBroker({
			topology: new NatsTopology(
				manifest,
				deployment.registration,
				deployment.profile,
			),
			nats: { ...deployment.runtime, maxReconnectAttempts: 3 },
			transport,
		});
	}
	assert.throws(
		() => connectWith({ publish: { maxCount: 0 } }),
		(error) =>
			error instanceof InvalidFlumeConfigurationError &&
			error.field === `${deployment.system}.transport.publish.maxCount`,
	);
	const broker = connectWith({ publish: { maxCount: 32 } });
	assert.deepEqual(broker.transportSettings.publish.maxCount, {
		value: 32,
		unit: "operations",
		source: "override",
	});
	assert.deepEqual(broker.transportSettings.settlement.timeoutMs, {
		value: 5000,
		unit: "ms",
		source: "default",
	});
	const settings = JSON.stringify(broker.transportSettings);
	const password = redis
		? new URL(deployment.runtimeUrl).password
		: deployment.runtime.pass;
	assert.ok(password && !settings.includes(password));

	const probe = new LoggingProbe({ info() {}, warn() {}, error() {} });
	const settled = Promise.withResolvers();
	probe.processed = (_sub, message) => settled.resolve(message.deliveryCount);
	const app = new Flume({
		namespace: "orders",
		broker,
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	let attempts = 0,
		backoffs = 0;
	let secondAttemptAt;
	const handler = {
		async handle() {
			if (++attempts === 1) throw new Error("temporary downstream outage");
			secondAttemptAt = performance.now();
		},
	};
	const customDelay = {
		hookRevision: member.hookRevision,
		backoff: () => {
			backoffs++;
			return 500;
		},
	};
	app.on(member, handler, redis ? undefined : customDelay);
	await broker.connect();
	try {
		if (redis) {
			const unsupported = new Flume({
				namespace: "orders",
				broker,
				codec: new JsonCodec(),
				clock: new SystemClock(),
				probe,
			});
			unsupported.on(topic.name, member.name, handler, {
				retryDelay: { initialMs: 500 },
			});
			try {
				await assert.rejects(
					unsupported.start(),
					(error) =>
						error instanceof InvalidFlumeConfigurationError &&
						error.field === "redis.subscription.retryDelay" &&
						error.reason === "unsupported-capability",
				);
			} finally {
				await unsupported.stop();
			}
		}
		await app.start();
		const publishStartedAt = performance.now();
		await app.emit(topic.name, "recover");
		const expired = AbortSignal.timeout(60000);
		const deliveryCount = await Promise.race([
			settled.promise,
			new Promise((_resolve, reject) =>
				expired.addEventListener("abort", () => reject(expired.reason), {
					once: true,
				}),
			),
		]);
		assert.equal(deliveryCount, 2);
		assert.equal(attempts, 2);
		if (redis) {
			assert.equal(deployment.reclaim.minIdleTime, 42000);
			// Redis records pending idle time in whole milliseconds.
			assert.ok(
				Math.ceil(secondAttemptAt - publishStartedAt) >=
					deployment.reclaim.minIdleTime,
				"Redis recovered before the registered idle time elapsed",
			);
		}
		assert.equal(backoffs, redis ? 0 : 1);
		console.log(
			JSON.stringify({
				node: process.version,
				adapter: deployment.system,
				tunedPublishCount: 32,
				transientAttempts: attempts,
				customDelayCalls: backoffs,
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
