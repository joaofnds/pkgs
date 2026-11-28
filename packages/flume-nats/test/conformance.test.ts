import { afterAll, expect, it, setDefaultTimeout } from "bun:test";
import { DeliveryAdmission, Topic, TopologyManifest } from "@joaofnds/flume";
import {
	brokerContractTests,
	expectTerminalProducer,
	redriveParkingPage,
	uniqueTopic,
} from "@joaofnds/flume-tck";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { addressFor, NatsStreamsBroker } from "../src";
import { NatsParkingTransport } from "../src/operator";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { RegisteredFixture } from "./support/registered-topology";

const leaseMs = 18000;
setDefaultTimeout(45000);

const runtime = {
	servers: NATS_URL,
	user: "tck-runtime",
	pass: "test",
	inboxPrefix: "_INBOX.tck",
};
const fixtures = new Map<TopologyManifest, RegisteredFixture>();
const admins: NatsHarness[] = [];
function registered(manifest: TopologyManifest) {
	const fixture = fixtures.get(manifest);
	if (!fixture) throw new Error("TCK registration missing");
	return fixture;
}
afterAll(async () => {
	await Promise.all(admins.map((admin) => admin[Symbol.asyncDispose]()));
});

brokerContractTests<NatsStreamsBroker>("NatsStreamsBroker", {
	capabilities: {
		redelivery: true,
		startFromBeginning: true,
		broadcast: true,
		redrive: true,
	},
	async provisionTopology(manifest) {
		const admin = await NatsHarness.start("tck-admin");
		admins.push(admin);
		const fixture = new RegisteredFixture(admin.jsm, manifest, {
			ackWaitMs: leaseMs,
		});
		await fixture.routes();
		fixtures.set(manifest, fixture);
	},
	async provisionSubscription(manifest, member) {
		await registered(manifest).enroll(member, runtime.user);
	},
	async readParking(manifest, topic) {
		const { jsm } = registered(manifest);
		const { stream } = addressFor(topic, manifest.generation);
		const { state } = await jsm.streams.info(stream.name);
		if (!state.messages) return [];
		const records: Uint8Array[] = [];
		for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
			const message = await jsm.streams.getMessage(stream.name, { seq });
			if (message) records.push(message.data);
		}
		return records;
	},
	async makeBroker({ manifest, instanceId, broadcastMember }) {
		const fixture = registered(manifest);
		const members = broadcastMember
			? [broadcastMember]
			: manifest.topics.flatMap((row) =>
					row.subscriptions.filter(
						(m) => m.instanceId && m.instanceId === instanceId,
					),
				);

		const broker = new NatsStreamsBroker({
			topology: fixture.topology(),
			broadcastGrants: fixture.grants.filter((grant) =>
				members.some((m) => m.parking.key() === grant.member),
			),
			nats: runtime,
			admission: new DeliveryAdmission(),
			idleHeartbeat: 500,
			transport: { settlement: { timeoutMs: 200 } },
			instanceId,
			concurrency: 1,
		});
		await broker.connect();
		return broker;
	},
	closeBroker: (broker) => broker.close(),
	async redrive(manifest, parking) {
		await using transport = await NatsParkingTransport.connect(
			registered(manifest).topology(),
			{
				servers: NATS_URL,
				user: "tck-replay",
				pass: "test",
				inboxPrefix: "_INBOX.replay",
			},
		);
		return await redriveParkingPage(transport, parking);
	},
	deliveryTimeoutMs: leaseMs + 3000,
	quietWindowMs: leaseMs + 500,
});

it("refuses a new producer-only facade after its native connection ends", async () => {
	const topic = new Topic(uniqueTopic());
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	await harness.provision({ topics: [topic] });
	const proxy = await harness.proxy();
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
	});
	await broker.publish(topic, Uint8Array.of(1));

	proxy.sever();

	await expectTerminalProducer(broker, topic.name);
});

it("refuses topology mutation on the same credential used by every conformance runtime", async () => {
	const generation = uniqueTopic(),
		topic = new Topic("owned");
	await using owner = await NatsHarness.start("tck-admin", { generation });
	const manifest = new TopologyManifest({
		generation,
		topics: [{ name: topic.name, subscriptions: [{ name: "designated" }] }],
	});
	const fixture = new RegisteredFixture(owner.jsm, manifest);
	await fixture.routes();
	const member = manifest.topics[0].subscriptions[0];
	await fixture.enroll(member);
	const topology = fixture.topology();
	const receipt = topology.consumerReceipt(member);
	await using caller = await connect(runtime);
	const limited = await jetstreamManager(caller, { timeout: 300 });
	// The target exists: both reads pass under the runtime account.
	expect((await limited.streams.info(receipt.stream.stream)).created).toBe(
		receipt.stream.created,
	);
	expect(
		(await limited.consumers.info(receipt.stream.stream, receipt.durable))
			.created,
	).toBe(receipt.created);
	await expect(limited.streams.purge(receipt.stream.stream)).rejects.toThrow();
	await expect(
		limited.consumers.delete(receipt.stream.stream, receipt.durable),
	).rejects.toThrow();
	expect((await topology.inspectConsumer(owner.jsm, member)).created).toBe(
		receipt.created,
	);
});
