import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { acknowledgingConsumer } from "../setups/acknowledging-consumer";
import { createdRecord } from "../setups/created-record";
import { emitNumbered } from "../setups/emit-numbered";
import { startedCharge } from "../setups/started-charge";
import { startedProducer } from "../setups/started-producer";

export const deliveryCases = {
	"carries an emitted event to a running subscription": async (
		fixture: ContractFixture,
	) => {
		const { app, handler } = await startedCharge(fixture);

		await app.emit(fixture.topic, "while running", { id: "order-1" });
		await fixture.until(
			"the running subscription handles the event",
			() => handler.events.items.length > 0,
		);

		assertClaim({
			claim: "the handler receives the emitted event, by id",
			actual: handler.ids,
			expected: ["order-1"],
		});
	},

	"delivers a freshly published event with delivery count 1": async (
		fixture: ContractFixture,
	) => {
		const { app, handler } = await startedCharge(fixture);

		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the event is handled",
			() => handler.events.items.length === 1,
		);

		assertClaim({
			claim: "the fresh delivery counts as attempt 1",
			actual: handler.deliveryCounts,
			expected: [1],
		});
	},

	"names no instance on a delivery any instance could have taken": async (
		fixture: ContractFixture,
	) => {
		const consumer = await acknowledgingConsumer(fixture);

		await fixture.resources.publish(new Uint8Array([1]));
		await fixture.until(
			"the message is delivered",
			() => consumer.received.items.length === 1,
		);

		assertClaim({
			claim: "the competing delivery names no instance",
			actual: consumer.received.items.map(({ instanceId }) => instanceId),
			expected: [undefined],
		});
	},

	"stamps a delivered message with the server time it was stored": async (
		fixture: ContractFixture,
	) => {
		await createdRecord(fixture);
		const consumer = await acknowledgingConsumer(fixture);

		const beforeMs = await fixture.resources.serverTime();
		await fixture.resources.publish(new Uint8Array([1]));
		const afterMs = await fixture.resources.serverTime();
		await fixture.until(
			"the message is delivered",
			() => consumer.received.items.length === 1,
		);

		const storedAtMs = consumer.received.items.map(
			({ storedAtServerMs }) => storedAtServerMs,
		);
		assertClaim({
			claim:
				"the message's stored time falls between the server times read before and after its publish",
			actual: storedAtMs,
			expected: storedAtMs.map((atMs) =>
				Math.min(Math.max(atMs, beforeMs), afterMs),
			),
		});
	},

	"delivers a body that is not UTF-8 byte for byte": async (
		fixture: ContractFixture,
	) => {
		const body = new Uint8Array([0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80]);
		const consumer = await acknowledgingConsumer(fixture);

		await fixture.resources.publish(body);
		await fixture.until(
			"the body is delivered",
			() => consumer.received.items.length === 1,
		);

		assertClaim({
			claim: "the body arrives byte for byte",
			actual: consumer.received.items.map((msg) => Array.from(msg.body)),
			expected: [Array.from(body)],
		});
	},

	"delivers nothing to a consumer once it is stopped": async (
		fixture: ContractFixture,
	) => {
		const stopped = await acknowledgingConsumer(fixture);
		await stopped.consumer.stop();

		await fixture.resources.publish(new Uint8Array([1]));
		await fixture.resources.publish(new Uint8Array([2]));
		const survivor = await acknowledgingConsumer(fixture);
		await fixture.until(
			"both events are delivered",
			() =>
				survivor.received.items.length + stopped.received.items.length === 2,
		);

		assertClaim({
			claim: "the stopped consumer receives nothing",
			actual: stopped.received.items.map((msg) => Array.from(msg.body)),
			expected: [],
		});
	},

	"starts a new subscription at messages published after it": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.publish(new Uint8Array([1]));
		const consumer = await acknowledgingConsumer(fixture);

		await fixture.resources.publish(new Uint8Array([2]));
		await fixture.until("the later message is delivered", () =>
			consumer.received.items.some((msg) => msg.body[0] === 2),
		);

		assertClaim({
			claim: "the subscription receives only the later message",
			actual: consumer.received.items.map((msg) => Array.from(msg.body)),
			expected: [[2]],
		});
	},

	"keeps what is published while a subscription has no consumer": async (
		fixture: ContractFixture,
	) => {
		const first = await startedCharge(fixture);
		await first.app.stop();
		const producer = await startedProducer(fixture);

		await producer.emit(fixture.topic, 1);
		const started = await startedCharge(fixture);
		await fixture.until(
			"the successor handles the event",
			() => started.handler.events.items.length === 1,
		);

		assertClaim({
			claim: "the successor handles the event once",
			actual: started.handler.payloads,
			expected: [1],
		});
	},

	"runs each event once": async (fixture: ContractFixture) => {
		const { app, handler } = await startedCharge(fixture);

		await emitNumbered(app, fixture.topic, 2);
		await fixture.until("the later event is handled", () =>
			handler.payloads.includes(2),
		);

		assertClaim({
			claim: "each event is handled once",
			actual: handler.payloads.toSorted(),
			expected: [1, 2],
		});
	},

	"settles an event once its handler succeeds, so nothing delivers it again":
		async (fixture: ContractFixture) => {
			const { app, handler } = await startedCharge(fixture);

			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the event is handled",
				() => handler.events.items.length === 1,
			);

			await fixture.resources.nothingPending("charge");
		},
};
