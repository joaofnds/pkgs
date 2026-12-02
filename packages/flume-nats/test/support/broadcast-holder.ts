import {
	ConsumerBindingError,
	ManifestTopicInput,
	RetryPolicy,
	Subscription,
	TopologyManifest,
} from "@joaofnds/flume";
import {
	NatsBroadcastGrant,
	NatsRegistration,
	NatsStreamsBroker,
	NatsTopology,
	NatsTopologyOptions,
	NoopBrokerProbe,
} from "../../src";

class ReconnectionReporter extends NoopBrokerProbe {
	reconnected(): void {
		process.send?.("reconnected");
	}
}

interface Input {
	servers: string;
	generation: string;
	topics: ManifestTopicInput[];
	registration: NatsRegistration;
	profile: NatsTopologyOptions;
	grant: NatsBroadcastGrant;
}

process.once("message", async (data: Input) => {
	const manifest = new TopologyManifest({
		generation: data.generation,
		topics: data.topics,
	});
	const member = manifest.topics[0].subscriptions[0];
	const broker = new NatsStreamsBroker(
		{
			topology: new NatsTopology(manifest, data.registration, data.profile),
			nats: {
				servers: data.servers,
				user: data.grant.principal,
				pass: "test",
				inboxPrefix: "_INBOX.tck",
				reconnectTimeWait: 250,
				reconnectJitter: 1,
			},
			broadcastGrants: [data.grant],
		},
		new ReconnectionReporter(),
	);
	try {
		await broker.connect();
		await broker.consume(
			new Subscription({
				...member,
				retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
				handler: { async handle() {} },
			}),
			async (msg) => {
				await msg.ack();
				process.send?.({ delivered: msg.id });
			},
		);
		process.send?.("bound");
		await new Promise<void>((resolve) =>
			process.once("message", () => resolve()),
		);
	} catch (error) {
		process.send?.(
			error instanceof ConsumerBindingError && error.reason === "refused"
				? "refused"
				: { failure: String(error) },
		);
	} finally {
		await broker.close();
		process.disconnect?.();
	}
});
