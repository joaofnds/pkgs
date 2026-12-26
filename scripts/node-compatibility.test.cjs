const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const { typeErrorsOf } = require("./test/type-errors-of.cjs");

const root = resolve(__dirname, "..");
const packagesRoot = join(root, "packages");
const packages = readdirSync(packagesRoot)
	.map((directory) => {
		const folder = join(packagesRoot, directory);
		const manifest = JSON.parse(
			readFileSync(join(folder, "package.json"), "utf8"),
		);
		const entrypoints =
			typeof manifest.exports === "string"
				? { ".": manifest.exports }
				: manifest.exports;

		return { folder, manifest, entrypoints };
	})
	.filter(({ manifest }) => !manifest.private);

describe("published packages under Node", () => {
	test("runs on the consumer runtime", () => {
		assert.equal(process.versions.bun, undefined);
		assert.ok(Number(process.versions.node.split(".")[0]) >= 24);
	});

	for (const { folder, manifest, entrypoints } of packages) {
		for (const [subpath, file] of Object.entries(entrypoints)) {
			const specifier = manifest.name + subpath.slice(1);

			test(`loads ${specifier} once, whether it is required or imported`, async () => {
				const consumerRequire = createRequire(join(folder, "package.json"));

				const required = consumerRequire(specifier);
				const imported = await import(
					pathToFileURL(consumerRequire.resolve(specifier))
				);

				assert.ok(Object.keys(required).length > 0);
				assert.strictEqual(required, imported);
			});

			test(`keeps the names of what ${specifier} exports`, () => {
				const consumerRequire = createRequire(join(folder, "package.json"));

				const functions = Object.entries(consumerRequire(specifier)).filter(
					([, exported]) => typeof exported === "function",
				);

				assert.deepEqual(
					functions.map(([, exported]) => exported.name),
					functions.map(([name]) => name),
				);
			});

			test(`ships the types of ${specifier}`, () => {
				const types = join(folder, file.replace(/\.js$/, ".d.ts"));

				assert.ok(readFileSync(types, "utf8").length > 0);
			});
		}

		test(`compiles the sources of ${manifest.name} without Bun's types`, () => {
			const files = Object.values(entrypoints).map((file) =>
				join(folder, file.replace("dist", "src").replace(/\.js$/, ".ts")),
			);

			const errors = typeErrorsOf({
				tsconfig: {
					extends: join(folder, "tsconfig.json"),
					files,
					include: [],
					compilerOptions: {
						types: ["node"],
						typeRoots: [join(root, "node_modules/@types")],
					},
				},
			});

			assert.equal(errors, "");
		});

		test(`keeps ${manifest.name} artifacts independent of Bun and test runners`, () => {
			const dist = join(folder, "dist");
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
	test("shares class identities between its entry points", async () => {
		const consumerRequire = createRequire(
			join(packagesRoot, "flume/package.json"),
		);
		const { Flume, JsonCodec, Topic } = consumerRequire("@joaofnds/flume");
		const { FakeClock, FakeProbe, FakeServer, RecordingHandler } =
			consumerRequire("@joaofnds/flume/testing");
		const { Envelope } = consumerRequire("@joaofnds/flume/adapter/testing");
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
		flume.on(
			{ topic: "order.placed", subscription: "charge-card" },
			chargeCard,
		);
		flume.on(
			{ topic: "order.placed", subscription: "send-receipt" },
			sendReceipt,
		);
		const broker = server.broker(flume.instanceId);
		await flume.start();
		await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });
		await broker.idle();

		assert.ok(broker.published[0].topic instanceof Topic);
		assert.deepEqual(
			codec.decode(Envelope.parse(broker.published[0].body).payload),
			{ orderId: "ord_123", cents: 4200 },
		);
		assert.deepEqual(
			[chargeCard.payloads, sendReceipt.payloads],
			[
				[{ orderId: "ord_123", cents: 4200 }],
				[{ orderId: "ord_123", cents: 4200 }],
			],
		);
		await flume.stop();
	});

	test("writes only what goes wrong to the console, as JSON lines, in a Flume built from a namespace and a broker", async () => {
		const program = `
			const { Flume, PermanentFailure } = require("@joaofnds/flume");
			const { FakeServer, RecordingHandler } = require("@joaofnds/flume/testing");
			(async () => {
				const server = new FakeServer();
				const flume = new Flume({ namespace: "billing", broker: server.connect });
				const receipts = new RecordingHandler();
				const declined = async () => { throw new PermanentFailure("card declined"); };
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "send-receipt" }, receipts);
				flume.on({ topic: "orders", subscription: "charge-card" }, { handle: declined });
				await flume.start();
				await flume.emit("orders", { orderId: "o-1" });
				await server.broker(flume.instanceId).idle();
				await flume.stop();
				process.stdout.write(JSON.stringify(receipts.payloads));
			})();
		`;

		const { stdout, stderr } = await promisify(execFile)(
			process.execPath,
			["-e", program],
			{ cwd: join(packagesRoot, "flume") },
		);

		const lines = stderr
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(JSON.parse(stdout), [{ orderId: "o-1" }]);
		assert.deepEqual(
			lines.map(({ event, subscription }) => ({ event, subscription })),
			[
				{ event: "flume.failed", subscription: "charge-card" },
				{ event: "flume.parked", subscription: "charge-card" },
			],
		);
	});
});

describe("flume adapter consumers", () => {
	const adapters = [
		{
			library: "flume-redis",
			factory: "redisBroker",
			options: { url: "redis://127.0.0.1:6379" },
		},
		{
			library: "flume-nats",
			factory: "natsBroker",
			options: { servers: ["nats://127.0.0.1:4222"], replicas: 1 },
		},
	];

	for (const { library, factory, options } of adapters) {
		test(`constructs the ${library} broker from its required options and closes it unconnected`, async () => {
			const consumerRequire = createRequire(
				join(packagesRoot, library, "package.json"),
			);
			const adapter = consumerRequire(`@joaofnds/${library}`);
			const { SystemClock, SystemRandom } = consumerRequire("@joaofnds/flume");
			const { createFlumeInstance } = consumerRequire(
				"@joaofnds/flume/adapter/testing",
			);

			const constructed = adapter[factory](options)(
				createFlumeInstance({
					clock: new SystemClock(),
					random: new SystemRandom(),
				}),
			);

			const connected = constructed.connected;
			await constructed.close(new AbortController().signal);

			assert.equal(connected, false);
		});
	}
});

describe("state-markov consumer", () => {
	test("returns states with the exported class identity", () => {
		const consumerRequire = createRequire(
			join(packagesRoot, "state-markov/package.json"),
		);
		const { State, StateMarkov } = consumerRequire("@joaofnds/state-markov");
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
	test("ticks on the Node interval timer until stopped", (context) => {
		context.mock.timers.enable({ apis: ["setInterval"] });
		const consumerRequire = createRequire(
			join(packagesRoot, "throughput/package.json"),
		);
		const { SetIntervalTicker } = consumerRequire("@joaofnds/throughput");
		const ticker = new SetIntervalTicker();
		let calls = 0;

		ticker.start(() => {
			calls += 1;
		}, 1);
		context.mock.timers.tick(1);
		ticker.stop();
		context.mock.timers.tick(10);

		assert.equal(calls, 1);
	});
});

describe("Nest consumer", () => {
	test("resolves the bee module under Node", async (context) => {
		const consumerRequire = createRequire(
			join(packagesRoot, "bee/package.json"),
		);
		const { BeeModule, BeeService } = consumerRequire("@joaofnds/bee");
		const { Test } = consumerRequire("@nestjs/testing");
		const { EventEmitterModule } = consumerRequire("@nestjs/event-emitter");

		const module = await Test.createTestingModule({
			imports: [
				BeeModule.forRoot({ redisOptions: {} }),
				EventEmitterModule.forRoot(),
			],
		}).compile();
		context.after(() => module.close());

		assert.ok(module.get(BeeService) instanceof BeeService);
	});

	test("resolves the streams connector module under Node", async (context) => {
		const consumerRequire = createRequire(
			join(packagesRoot, "streams-connector/package.json"),
		);
		const { StreamsConnectorModule, StreamsConnectorOptions } = consumerRequire(
			"@joaofnds/streams-connector",
		);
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
