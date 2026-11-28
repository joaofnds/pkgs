import {
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import {
	NoopBrokerProbe,
	type RedisParkingIncident,
	RedisStreamsBroker,
} from "../../src";

async function main() {
	const input = JSON.parse(await Bun.stdin.text());
	const manifest = new TopologyManifest(input.manifest);
	class ChildProbe extends NoopBrokerProbe {
		parkingIncident(issue: RedisParkingIncident) {
			console.log(JSON.stringify(["incident", issue.level, issue.id]));
		}
	}
	const broker = new RedisStreamsBroker(
		{
			manifest,
			registration: input.registration,
			consumerName: input.worker,
			redis: input.redis,
			readTimeout: 25,
			healthCheckInterval: 25,
			readCount: 1,
			reclaim: { interval: 250, staggerMs: 0 },
		},
		new ChildProbe(),
	);
	const app = new Flume({
		broker,
		namespace: "orders",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new FakeProbe(),
	});
	const health = app.on(manifest.topics[0].subscriptions[0], {
		async handle(event) {
			console.log(JSON.stringify(["invoke", event.payload]));
			if (!String(event.payload).startsWith("healthy"))
				throw new PermanentFailure("cannot fulfil order");
		},
	});
	await broker.connect();
	await app.start();
	console.log(JSON.stringify(["ready"]));
	let previous = "";
	setInterval(() => {
		if (previous !== health.state.status) {
			previous = health.state.status;
			console.log(JSON.stringify(["health", previous]));
		}
	}, 20).unref();
}
void main();
