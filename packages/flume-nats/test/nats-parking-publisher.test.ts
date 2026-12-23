import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { JetStreamApiError } from "@nats-io/jetstream";
import { parkingSubject } from "../src/nats-names";
import { NatsParkingPublisher } from "../src/nats-parking-publisher";
import { IN_PROCESS_RETRY_DELAY_MS } from "../src/repeated-while-in-process";
import { StreamPublisher } from "../src/stream-publisher";
import { undecided } from "../src/test-support/undecided";
import { declaration } from "./support/declaration";
import { inProcessAnswers } from "./support/in-process-answers";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { untilWaitingPast } from "./support/until-waiting-past";

const FRAME = new Uint8Array([7]);
const unbounded = new AbortController().signal;

const DUPLICATE_IN_PROCESS = 10158;

describe(NatsParkingPublisher, () => {
	let session: JetStreamInspector;

	beforeAll(async () => {
		session = await JetStreamInspector.connect();
	});

	afterAll(() => session.close());

	it("parks again an event whose first copy the server is still storing", async () => {
		const clock = new FakeClock();
		const [subscription] = declaration(uniqueTestTopic().topic).subscriptions;
		await using server = await inProcessAnswers(parkingSubject(subscription));
		const publisher = new NatsParkingPublisher(
			new StreamPublisher(() => session, {
				clock,
				random: new FakeRandom(0.5),
			}),
		);
		const parking = publisher.publish(subscription, FRAME, "park-1", unbounded);
		await untilWaitingPast(0, clock);
		server.store();

		clock.advance(2 * IN_PROCESS_RETRY_DELAY_MS);
		await parking;

		expect(server.requests).toBe(2);
	});

	it("gives up an event the server is still storing once its park is abandoned", async () => {
		const clock = new FakeClock();
		const abandoned = new AbortController();
		const [subscription] = declaration(uniqueTestTopic().topic).subscriptions;
		await using server = await inProcessAnswers(parkingSubject(subscription));
		const publisher = new NatsParkingPublisher(
			new StreamPublisher(() => session, {
				clock,
				random: new FakeRandom(0.5),
			}),
		);
		const parking = rejectionOf(
			publisher.publish(subscription, FRAME, "park-1", abandoned.signal),
		);
		await untilWaitingPast(0, clock);

		abandoned.abort();

		expect({
			rejection: await parking,
			requests: server.requests,
		}).toEqual({
			rejection: undecided(
				expect.objectContaining({
					constructor: JetStreamApiError,
					code: DUPLICATE_IN_PROCESS,
				}),
			),
			requests: 1,
		});
	});
});
