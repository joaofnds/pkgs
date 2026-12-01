import { expect, it } from "bun:test";
import {
	Broker,
	DeliveredMessage,
	DeliveryMode,
	JsonRecord,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { ContractFixture, encode } from "./contract-fixture";
import { uniqueTopic } from "./wait";

const bodyOf = (message: DeliveredMessage): string =>
	new TextDecoder().decode(message.body);

function recordDelivery(messages: DeliveredMessage[]) {
	return async (message: DeliveredMessage): Promise<void> => {
		messages.push(message);
		await message.ack();
	};
}

function expectEntitlement(
	messages: readonly DeliveredMessage[],
	topic: Topic,
	bodies: readonly string[],
	description: string,
): void {
	const actual = messages.map((message) => ({
		body: bodyOf(message),
		topic: message.topic.name,
		deliveryCount: message.deliveryCount,
	}));
	const expected = [...bodies]
		.sort((a, b) => a.localeCompare(b))
		.map((body) => ({
			body,
			topic: topic.name,
			deliveryCount: 1,
		}));

	expect(
		actual.sort((a, b) => a.body.localeCompare(b.body)),
		description,
	).toEqual(expected);
	expect(new Set(messages.map((message) => message.id)).size, description).toBe(
		bodies.length,
	);
}

export function registerCompetingTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("splits work across competing consumers in the same group", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "shared" }]);
		const first = await fixture.broker({ consumerName: "tck-instance-a" });
		const second = await fixture.broker({ consumerName: "tck-instance-b" });
		const a: DeliveredMessage[] = [];
		const b: DeliveredMessage[] = [];
		const release = Promise.withResolvers<void>();
		const recordB = recordDelivery(b);
		let peerSettled = false;
		await fixture.consume(first, topic, "shared", async (message) => {
			a.push(message);
			await release.promise;
			await message.ack();
		});

		const slots = fixture.member(topic.name, "shared").execution.slots;
		const remaining = Array.from({ length: slots }, (_, i) => `event-${i + 1}`);
		try {
			await first.publish(topic, encode("held"));
			await fixture.waitFor(
				() => a.length >= 1,
				"consumer A did not start its held event",
			);
			for (const body of remaining) await first.publish(topic, encode(body));
			await fixture.consume(second, topic, "shared", async (message) => {
				await recordB(message);
				peerSettled = true;
			});
			await fixture.waitFor(
				() => peerSettled,
				"consumer B did not receive an event while A was held",
			);
		} finally {
			release.resolve();
		}

		const bodies = ["held", ...remaining];
		await fixture.waitFor(() => a.length + b.length >= bodies.length);
		await fixture.quiet();

		expect(a.map(bodyOf)).toContain("held");
		expectEntitlement(
			[...a, ...b],
			topic,
			bodies,
			"competing deliveries through the quiet window",
		);
	});
}

export function registerSubscriptionTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("delivers every event to each independent subscription", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "first" }, { name: "second" }]);
		const broker = await fixture.broker();
		const first: DeliveredMessage[] = [];
		const second: DeliveredMessage[] = [];
		await fixture.consume(broker, topic, "first", recordDelivery(first));
		await fixture.consume(broker, topic, "second", recordDelivery(second));

		const bodies = ["first event", "second event"];
		for (const body of bodies) await broker.publish(topic, encode(body));
		await fixture.waitFor(
			() => first.length >= bodies.length && second.length >= bodies.length,
		);
		await fixture.quiet();

		expectEntitlement(first, topic, bodies, "first subscription");
		expectEntitlement(second, topic, bodies, "second subscription");
	});
}

export function registerBroadcastTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	registerFacadeBroadcastTests(fixture);
	registerPortBroadcastTests(fixture);
}

function registerFacadeBroadcastTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	if (fixture.options.provisionSubscription) {
		it("binds each declared broadcast instance through the facade", async () => {
			const topic = uniqueTopic();
			const instances = ["east", "west"];
			await fixture.deploy(
				topic,
				instances.map((instanceId) => ({
					name: "cache",
					namespace: fixture.namespace,
					delivery: DeliveryMode.Broadcast,
					instanceId,
				})),
			);
			const east = new RecordingHandler();
			const west = new RecordingHandler();
			const eastMember = fixture.member(topic, "cache", "east");
			const westMember = fixture.member(topic, "cache", "west");
			const first = fixture.flume(
				await fixture.broker({ broadcastMember: eastMember }),
			);
			const second = fixture.flume(
				await fixture.broker({ broadcastMember: westMember }),
			);
			first.on(eastMember, east);
			second.on(westMember, west);
			await first.start();
			await second.start();

			await first.emit(topic, new JsonRecord([["key", "item"]]));
			await fixture.waitFor(
				() => east.events.length > 0 && west.events.length > 0,
			);
			await fixture.quiet();
			expect(east.payloads()).toEqual([{ key: "item" }]);
			expect(west.payloads()).toEqual([{ key: "item" }]);
		});
	}
}

function registerPortBroadcastTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("delivers every event to each instance's own broadcast group", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [
			{
				name: "cache",
				delivery: DeliveryMode.Broadcast,
				instanceId: "tck-inst-a",
			},
			{
				name: "cache",
				delivery: DeliveryMode.Broadcast,
				instanceId: "tck-inst-b",
			},
		]);
		const a = await fixture.broker({ instanceId: "tck-inst-a" });
		const b = await fixture.broker({ instanceId: "tck-inst-b" });
		const first: DeliveredMessage[] = [];
		const second: DeliveredMessage[] = [];
		const broadcast = { delivery: DeliveryMode.Broadcast };
		await fixture.consume(a, topic, "cache", recordDelivery(first), broadcast);
		await fixture.consume(b, topic, "cache", recordDelivery(second), broadcast);

		const bodies = ["invalidate first", "invalidate second"];
		for (const body of bodies) await a.publish(topic, encode(body));
		await fixture.waitFor(
			() => first.length >= bodies.length && second.length >= bodies.length,
		);
		await fixture.quiet();

		expectEntitlement(first, topic, bodies, "first broadcast instance");
		expectEntitlement(second, topic, bodies, "second broadcast instance");
	});
}
