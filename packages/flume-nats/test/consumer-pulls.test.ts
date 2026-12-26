import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemRandom } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";
import { AckPolicy } from "@nats-io/jetstream";
import { headers, nanos, TimeoutError } from "@nats-io/transport-node";

import { ConsumerPulls } from "../src/consumer-pulls";
import { pullSubject } from "../src/nats-names";
import { Pull } from "../src/pull-source";
import { PullStatusError } from "../src/pull-status-error";
import { consumerPullsOver } from "./support/consumer-pulls-over";
import { deliveredBodies } from "./support/delivered-bodies";
import { FailingPull } from "./support/failing-pull";
import { HandAnsweredServer } from "./support/hand-answered-server";
import { JetStreamInspector } from "./support/jetstream-inspector";

const EXPIRES_MS = 3_000;
const ANSWER_LATENESS_MS = 2_000;

describe(ConsumerPulls, () => {
	let inspector: JetStreamInspector;
	let clock: FakeClock;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	beforeEach(() => {
		clock = new FakeClock(new Date(0));
	});

	describe("from a consumer holding three messages", () => {
		const consumer = "shipping";
		let stream: string;
		let subject: string;

		beforeEach(async () => {
			const { streams, consumers } = inspector.manager;

			stream = `pulls-${new SystemRandom().id()}`;
			subject = pullSubject({ stream, consumer });
			await streams.add({ name: stream, subjects: [stream] });
			await consumers.add(stream, {
				durable_name: consumer,
				ack_policy: AckPolicy.Explicit,
			});

			for (const body of ["1", "2", "3"]) {
				await inspector.client.publish(stream, body);
			}
		});

		afterEach(() => inspector.manager.streams.delete(stream));

		it.each([{ kind: "waiting" as const }, { kind: "ready" as const }])(
			"takes no more than the batch of a $kind pull",
			async ({ kind }) => {
				const pull = consumerPullsOver(inspector.connection, {
					kind,
					subject,
					clock,
				}).pull({
					batch: 2,
					expiresMs: EXPIRES_MS,
				});

				const bodies = await deliveredBodies(pull);

				const { num_ack_pending, num_pending, num_waiting } =
					await inspector.manager.consumers.info(stream, consumer);

				expect({
					bodies,
					num_ack_pending,
					num_pending,
					num_waiting,
					timers: clock.pendingTimers,
				}).toEqual({
					bodies: ["1", "2"],
					num_ack_pending: 2,
					num_pending: 1,
					num_waiting: 0,
					timers: 0,
				});
			},
		);

		it.each([
			{ kind: "waiting" as const, expiresMs: 100, ends: "once it expires" },
			{ kind: "ready" as const, expiresMs: EXPIRES_MS, ends: "at once" },
		])(
			"ends a $kind pull $ends with the messages there are",
			async ({ kind, expiresMs }) => {
				const pull = consumerPullsOver(inspector.connection, {
					kind,
					subject,
					clock,
				}).pull({
					batch: 5,
					expiresMs,
				});

				expect(await deliveredBodies(pull)).toEqual(["1", "2", "3"]);
			},
		);

		it.each([
			{
				lastAtMs: EXPIRES_MS / 2,
				failsAtMs: EXPIRES_MS + ANSWER_LATENESS_MS,
				since: "the server was due to end it",
			},
			{
				lastAtMs: EXPIRES_MS + 1,
				failsAtMs: EXPIRES_MS + 1 + ANSWER_LATENESS_MS,
				since: "a message that came after the server was due to end it",
			},
		])(
			"fails a pull left silent for two seconds since $since, and no sooner",
			async ({ lastAtMs, failsAtMs }) => {
				const pull = consumerPullsOver(inspector.connection, {
					kind: "waiting",
					subject,
					clock,
				}).pull({
					batch: 5,
					expiresMs: EXPIRES_MS,
				});
				const failing = new FailingPull(pull);
				await failing.arrivedMessages(3);
				clock.advance(lastAtMs);
				await inspector.client.publish(stream, "4");
				await failing.arrivedMessages(4);

				clock.advance(failsAtMs - lastAtMs - 1);
				await inspector.connection.flush();
				const endedEarly = failing.ended;
				clock.advance(1);

				expect({ endedEarly, failure: await failing.failure }).toEqual({
					endedEarly: false,
					failure: expect.any(TimeoutError),
				});
			},
		);
	});

	describe("from a server that answers by hand", () => {
		let server: HandAnsweredServer;

		beforeEach(async () => {
			server = await HandAnsweredServer.start();
		});

		afterEach(() => server[Symbol.asyncDispose]());

		it.each([
			{
				kind: "waiting" as const,
				asks: { batch: 3, expires: nanos(EXPIRES_MS) },
			},
			{ kind: "ready" as const, asks: { batch: 3, no_wait: true } },
		])("asks a $kind pull's batch of the consumer", async ({ kind, asks }) => {
			const pull = consumerPullsOver(inspector.connection, {
				kind,
				subject: server.subject,
				clock,
			}).pull({ batch: 3, expiresMs: EXPIRES_MS });

			const request = await server.nextRequest();
			pull.stop();

			expect(request.json<unknown>()).toEqual(asks);
		});

		it("fails with the status the server refuses it with", async () => {
			const pull = consumerPullsOver(inspector.connection, {
				kind: "waiting",
				subject: server.subject,
				clock,
			}).pull({ batch: 3, expiresMs: EXPIRES_MS });
			const request = await server.nextRequest();

			request.respond("", { headers: headers(409, "Consumer Deleted") });

			expect(await rejectionOf(deliveredBodies(pull))).toEqual(
				new PullStatusError(409, "Consumer Deleted"),
			);
		});

		it.each([
			{ kind: "waiting" as const, withinMs: EXPIRES_MS + ANSWER_LATENESS_MS },
			{ kind: "ready" as const, withinMs: ANSWER_LATENESS_MS },
		])(
			"fails a $kind pull the server left unanswered for $withinMs ms, and no sooner",
			async ({ kind, withinMs }) => {
				const pull = consumerPullsOver(inspector.connection, {
					kind,
					subject: server.subject,
					clock,
				}).pull({ batch: 3, expiresMs: EXPIRES_MS });
				await server.nextRequest();
				const failing = new FailingPull(pull);

				clock.advance(withinMs - 1);
				await inspector.connection.flush();
				const endedEarly = failing.ended;
				clock.advance(1);

				expect({ endedEarly, failure: await failing.failure }).toEqual({
					endedEarly: false,
					failure: expect.any(TimeoutError),
				});
			},
		);

		describe.each([
			{ when: "stopped", end: (pull: Pull) => pull.stop() },
			{ when: "drained", end: (pull: Pull) => pull.drain() },
		])("when $when", ({ end }) => {
			it("ends without a failure", async () => {
				const pull = consumerPullsOver(inspector.connection, {
					kind: "waiting",
					subject: server.subject,
					clock,
				}).pull({ batch: 3, expiresMs: EXPIRES_MS });
				await server.nextRequest();
				const bodies = deliveredBodies(pull);

				end(pull);

				expect({ bodies: await bodies, timers: clock.pendingTimers }).toEqual({
					bodies: [],
					timers: 0,
				});
			});
		});
	});
});
