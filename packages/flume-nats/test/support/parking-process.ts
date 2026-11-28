import {
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { NatsStreamsBroker, NatsTopology } from "../../src";
import { parkingSubscription } from "./parking-subscription";
import { fixtureManifest } from "./registered-topology";

async function run() {
	const config = JSON.parse(process.argv[2]);
	const sub = parkingSubscription(config.topic);
	const manifest = fixtureManifest({
		generation: config.generation,
		subscriptions: [sub],
	});
	const topology = new NatsTopology(
		manifest,
		config.registration,
		config.options,
	);
	const broker = new NatsStreamsBroker({
		topology,
		nats: {
			servers: config.url,
			user: "park-denied",
			pass: "test",
			reconnect: false,
		},
		ackWait: 15000,
		idleHeartbeat: 500,
	});
	await broker.connect();
	const probe = new FakeProbe();
	const app = new Flume({
		namespace: "parking",
		broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	let calls = 0;
	app.on(manifest.requireSubscription(sub), {
		async handle() {
			calls++;
			throw new PermanentFailure("invalid order");
		},
	});
	await app.start();
	while (!probe.settlementFailedCalls.length) await Bun.sleep(10);
	// The parent replaces this process after the durable parking decision and failed sink write.
	process.stdout.write(
		JSON.stringify({ calls, failed: probe.settlementFailedCalls.length }) +
			"\n",
		() => process.exit(0),
	);
}
void run().catch((cause) => {
	console.error(cause);
	process.exit(1);
});
