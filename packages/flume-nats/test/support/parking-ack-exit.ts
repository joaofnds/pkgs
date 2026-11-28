import assert from "node:assert/strict";
import { Subscription } from "@joaofnds/flume";
import { NatsStreamsBroker, NatsTopology } from "../../src";
import { parkingSubscription } from "./parking-subscription";
import { fixtureManifest } from "./registered-topology";

export function singleSeat(topic: string) {
	return new Subscription({
		...parkingSubscription(topic),
		parkingRetry: { maxPending: 1, attemptTimeoutMs: 500 },
		execution: { slots: 1, handlerDeadlineMs: 2000 },
	});
}

async function run() {
	const { topic, generation, url, registration, options, send } = JSON.parse(
		process.argv[2],
	);
	const sub = singleSeat(topic),
		manifest = fixtureManifest({ generation, subscriptions: [sub] });
	const member = manifest.requireSubscription(sub);
	const broker = new NatsStreamsBroker({
		topology: new NatsTopology(manifest, registration, options),
		nats: {
			servers: url,
			user: "tck-runtime",
			pass: "test",
			inboxPrefix: "_INBOX.tck",
		},
	});
	await broker.connect();
	await broker.consume(sub, async (msg) => {
		assert.equal(msg.id, "2");
		assert.equal(await msg.disposition?.begin(), "invoke");
		await msg.park(member.parking, msg.body);
		process.send?.("parked");
		if (send) await msg.ack();
	});
	process.send?.("ready");
}
if (require.main === module)
	void run().catch((cause) => {
		console.error(cause);
		process.exit(1);
	});
