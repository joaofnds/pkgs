import { ParkingOperator, ReplayIntentStore } from "@joaofnds/flume/operator";
import { NatsTopology } from "../../src";
import { NatsParkingTransport } from "../../src/operator";
import { fixtureManifest } from "./registered-topology";
import {
	type RelayFixture,
	replayLogin,
	replayMembers,
} from "./replay-fixture";

async function relay(config: RelayFixture) {
	const subscriptions = replayMembers(config.topic);
	const manifest = fixtureManifest({
		generation: config.generation,
		subscriptions,
	});
	const topology = new NatsTopology(manifest, config.registration, {
		profile: "single-node-test",
		liveBytes: 1024 ** 2,
		parkingBytes: 1024 ** 2,
	});
	const member = manifest.requireSubscription(subscriptions[0]);
	await using native = await NatsParkingTransport.connect(topology, {
		...replayLogin,
		servers: config.url,
	});
	const store = ReplayIntentStore.open(config.directory);
	const operator = new ParkingOperator(native, store);
	if ((await operator.relay(member.parking, config.intentId)) !== 1)
		throw new Error("relay did not reserve its attempt");
	await store.waitForRetirement();
}

void relay(JSON.parse(process.argv[2])).catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
