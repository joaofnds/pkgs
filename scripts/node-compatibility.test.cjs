const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { setTimeout } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");

const packagesRoot = resolve(__dirname, "../packages");
const packages = readdirSync(packagesRoot)
	.map((directory) => {
		const root = join(packagesRoot, directory);
		const manifest = JSON.parse(
			readFileSync(join(root, "package.json"), "utf8"),
		);

		return { root, manifest };
	})
	.filter(({ manifest }) => !manifest.private);

describe("published packages under Node", () => {
	test("runs on the consumer runtime", () => {
		assert.equal(process.versions.bun, undefined);
		assert.ok(Number(process.versions.node.split(".")[0]) >= 24);
	});

	for (const { root, manifest } of packages) {
		const entrypoints = manifest.exports ?? { ".": { default: manifest.main } };

		for (const [subpath, entry] of Object.entries(entrypoints)) {
			test(`loads ${manifest.name}${subpath.slice(1)} through CommonJS and ESM`, async () => {
				const consumerRequire = createRequire(join(root, "package.json"));
				const specifier = manifest.exports
					? manifest.name + subpath.slice(1)
					: root;

				const commonjs = consumerRequire(specifier);
				const esm = await import(
					pathToFileURL(consumerRequire.resolve(specifier))
				);

				assert.ok(Object.keys(commonjs).length > 0);
				assert.strictEqual(esm.default, commonjs);
				assert.deepEqual(
					Object.fromEntries(
						Object.keys(commonjs).map((name) => [name, esm[name]]),
					),
					commonjs,
				);
				assert.ok(
					readFileSync(join(root, entry.types ?? manifest.types), "utf8")
						.length > 0,
				);
			});
		}

		test(`keeps ${manifest.name} artifacts independent of Bun and test runners`, () => {
			const dist = join(root, "dist");
			const sources = readdirSync(dist, { recursive: true })
				.filter((file) => /\.(?:js|d\.ts)$/.test(file))
				.map((file) => [file, readFileSync(join(dist, file), "utf8")]);

			const forbidden = sources.filter(
				([file, source]) =>
					/\.(?:test|spec)\./.test(file) ||
					/["'](?:bun(?::[^"']*)?|bun-types|vitest(?:\/[^"']*)?)["']/.test(
						source,
					) ||
					/\bBun\s*\./.test(source),
			);

			assert.deepEqual(
				forbidden.map(([file]) => file),
				[],
			);
		});
	}
});

describe("flume consumer", () => {
	test("shares exported class identities with the testing subpath", async () => {
		const consumerRequire = createRequire(
			join(packagesRoot, "flume/package.json"),
		);
		const { Flume, JsonCodec, Topic, Envelope } =
			consumerRequire("@joaofnds/flume");
		const {
			FakeBroker,
			FakeClock,
			FakeServer,
			FakeProbe,
			PublishedMessage,
			RecordingHandler,
		} = consumerRequire("@joaofnds/flume/testing");
		const server = new FakeServer();
		const codec = new JsonCodec();
		const flume = new Flume({
			namespace: "billing",
			broker: server.connect,
			codec,
			clock: new FakeClock(),
			probe: new FakeProbe(),
		});

		const chargeCard = new RecordingHandler();
		const sendReceipt = new RecordingHandler();
		flume.topic("order.placed");
		flume.on("order.placed", "charge-card", chargeCard);
		flume.on("order.placed", "send-receipt", sendReceipt);
		const broker = server.broker(flume.instanceId);
		assert.ok(broker instanceof FakeBroker);
		await flume.start();
		await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });
		await broker.idle();

		assert.ok(broker.published[0] instanceof PublishedMessage);
		assert.ok(broker.published[0].destination instanceof Topic);
		assert.deepEqual(
			codec.decode(Envelope.parse(broker.published[0].body).payload),
			{ orderId: "ord_123", cents: 4200 },
		);
		assert.deepEqual(
			[chargeCard.payloads(), sendReceipt.payloads()],
			[
				[{ orderId: "ord_123", cents: 4200 }],
				[{ orderId: "ord_123", cents: 4200 }],
			],
		);
		await flume.stop();
	});

	test("logs a Flume built from only a namespace and a broker as JSON lines on the console", async () => {
		const program = `
			const { Flume } = require("@joaofnds/flume");
			const { FakeServer, RecordingHandler } = require("@joaofnds/flume/testing");
			(async () => {
				const server = new FakeServer();
				const flume = new Flume({ namespace: "billing", broker: server.connect });
				const handler = new RecordingHandler();
				flume.topic("orders");
				flume.on("orders", "charge", handler);
				const broker = server.broker(flume.instanceId);
				await flume.start();
				await flume.emit("orders", { orderId: "o-1" });
				await broker.idle();
				await flume.stop();
				process.stderr.write(JSON.stringify(handler.payloads()));
			})();
		`;

		const { stdout, stderr } = await promisify(execFile)(
			process.execPath,
			["-e", program],
			{ cwd: join(packagesRoot, "flume") },
		);

		const lines = stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(JSON.parse(stderr), [{ orderId: "o-1" }]);
		assert.deepEqual(
			lines.find(({ event }) => event === "flume.published"),
			{ event: "flume.published", topic: "orders" },
		);
		assert.deepEqual(lines.map(({ event }) => event).sort(), [
			"flume.processed",
			"flume.published",
		]);
	});

	test("exposes the error class thrown by its public parser", () => {
		const { Envelope, TruncatedEnvelopeError } = require("../packages/flume");

		assert.throws(
			() => Envelope.parse(new Uint8Array()),
			TruncatedEnvelopeError,
		);
	});
});

describe("flume adapter consumers", () => {
	const adapters = [
		{
			library: "flume-redis",
			factory: "redisBroker",
			broker: "RedisBroker",
			options: { url: "redis://127.0.0.1:6379" },
		},
		{
			library: "flume-nats",
			factory: "natsBroker",
			broker: "NatsBroker",
			options: { servers: ["nats://127.0.0.1:4222"], replicas: 1 },
		},
	];

	for (const { library, factory, broker, options } of adapters) {
		test(`constructs the ${library} broker from its required options and closes it unconnected`, async () => {
			const consumerRequire = createRequire(
				join(packagesRoot, library, "package.json"),
			);
			const adapter = consumerRequire(`@joaofnds/${library}`);
			const { createFlumeInstance, SystemClock, SystemRandom } =
				consumerRequire("@joaofnds/flume");

			const constructed = adapter[factory](options)(
				createFlumeInstance({
					clock: new SystemClock(),
					random: new SystemRandom(),
				}),
			);

			assert.ok(constructed instanceof adapter[broker]);
			await constructed.close(new AbortController().signal);
		});
	}
});

describe("state-markov consumer", () => {
	test("returns states with the exported class identity", () => {
		const { State, StateMarkov } = require("../packages/state-markov");
		const chain = new StateMarkov({
			queued: { delivered: 1 },
			delivered: { delivered: 1 },
		});

		chain.transition();

		assert.ok(chain.currentState instanceof State);
		assert.equal(chain.currentState.toString(), "delivered");
	});
});

describe("throughput consumer", () => {
	test(
		"starts and stops the Node timer through its public API",
		{ timeout: 2000 },
		async (context) => {
			const { SetIntervalTicker } = require("../packages/throughput");
			const ticker = new SetIntervalTicker();
			const firstTick = Promise.withResolvers();
			let calls = 0;
			context.after(() => ticker.stop());

			ticker.start(() => {
				calls += 1;
				firstTick.resolve();
			}, 1);
			await firstTick.promise;
			ticker.stop();
			const callsAtStop = calls;
			await setTimeout(10);

			assert.ok(callsAtStop > 0);
			assert.equal(calls, callsAtStop);
		},
	);
});

describe("Nest consumer", () => {
	test("preserves bee constructor injection tokens", () => {
		const consumerRequire = createRequire(
			join(packagesRoot, "bee/package.json"),
		);
		const { BeeService, BeeConfig } = consumerRequire("./");
		const { EventEmitter2 } = consumerRequire("@nestjs/event-emitter");

		assert.deepEqual(Reflect.getMetadata("design:paramtypes", BeeService), [
			BeeConfig,
			EventEmitter2,
		]);
	});

	test("resolves the streams connector module under Node", async (context) => {
		const consumerRequire = createRequire(
			join(packagesRoot, "streams-connector/package.json"),
		);
		const { StreamsConnectorModule, StreamsConnectorOptions } =
			consumerRequire("./");
		const { Test } = consumerRequire("@nestjs/testing");
		const { EventEmitter2 } = consumerRequire("@nestjs/event-emitter");
		const options = new StreamsConnectorOptions({
			redis: {},
			stream: {
				group: "node-consumer",
				consumer: "node-consumer",
				readTimeout: 100,
				maxLen: 10,
				deadMaxLen: 10,
			},
			reclaim: {
				interval: 100,
				count: 10,
				throughputThreshold: 10,
				minIdleTime: 100,
				maxDeliveries: 10,
			},
			receiveEvents: [],
			sendEvents: [],
			eventEmitter: new EventEmitter2(),
		});

		const module = await Test.createTestingModule({
			imports: [
				StreamsConnectorModule.registerAsync({ useFactory: () => options }),
			],
		}).compile();
		context.after(() => module.close());

		assert.strictEqual(module.get(StreamsConnectorOptions), options);
	});
});
