import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	AckPolicy,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import {
	connect,
	createInbox,
	headers,
	Msg,
	NatsConnection,
	nanos,
	Subscription,
	TimeoutError,
} from "@nats-io/transport-node";
import { ConsumerPulls, PullKind } from "../src/consumer-pulls";
import { Pull } from "../src/nats-consumer";
import { pullSubject } from "../src/nats-names";
import { PullStatusError } from "../src/pull-status-error";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";

const EXPIRES_MS = 3_000;
const ANSWER_LATENESS_MS = 2_000;

/** What a pull brings before it ends, each added to `bodies` as it arrives. */
async function delivered(pull: Pull, bodies: string[] = []): Promise<string[]> {
	for await (const delivery of pull)
		bodies.push(new TextDecoder().decode(delivery.data));
	return bodies;
}

describe(ConsumerPulls, () => {
	const random = new SystemRandom();
	const systemClock = new SystemClock();
	let connection: NatsConnection;
	let clock: FakeClock;

	beforeAll(async () => {
		connection = await connect({ servers: brokerUrl() });
	});

	afterAll(() => connection.close());

	beforeEach(() => {
		clock = new FakeClock(new Date(0));
	});

	function pulls(kind: PullKind, subject: string): ConsumerPulls {
		return new ConsumerPulls({
			connection,
			subject,
			kind,
			clock,
			lookup: async () => undefined,
		});
	}

	describe("from a consumer holding three messages", () => {
		const consumer = "shipping";
		let manager: JetStreamManager;
		let stream: string;

		beforeEach(async () => {
			manager = await jetstreamManager(connection);
			stream = `pulls-${random.id()}`;
			await manager.streams.add({ name: stream, subjects: [stream] });
			await manager.consumers.add(stream, {
				durable_name: consumer,
				ack_policy: AckPolicy.Explicit,
			});
			for (const body of ["1", "2", "3"])
				await jetstream(connection).publish(stream, body);
		});

		afterEach(() => manager.streams.delete(stream));

		it.each([{ kind: "waiting" as const }, { kind: "ready" as const }])(
			"takes no more than the batch of a $kind pull",
			async ({ kind }) => {
				const pull = pulls(kind, pullSubject({ stream, consumer })).pull({
					batch: 2,
					expiresMs: EXPIRES_MS,
				});

				const bodies = await delivered(pull);

				const { num_ack_pending, num_pending, num_waiting } =
					await manager.consumers.info(stream, consumer);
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
				const pull = pulls(kind, pullSubject({ stream, consumer })).pull({
					batch: 5,
					expiresMs,
				});

				expect(await delivered(pull)).toEqual(["1", "2", "3"]);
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
				const pull = pulls("waiting", pullSubject({ stream, consumer })).pull({
					batch: 5,
					expiresMs: EXPIRES_MS,
				});
				const arrived: string[] = [];
				let ended = false;
				const ending = rejectionOf(delivered(pull, arrived)).finally(() => {
					ended = true;
				});
				const arrival = (count: number) =>
					pollUntil(
						`message ${count} arrives`,
						() => arrived.length === count,
						1_000,
						systemClock,
					);
				await arrival(3);
				clock.advance(lastAtMs);
				await jetstream(connection).publish(stream, "4");
				await arrival(4);

				clock.advance(failsAtMs - lastAtMs - 1);
				await connection.flush();
				const endedEarly = ended;
				clock.advance(1);

				expect({ endedEarly, failure: await ending }).toEqual({
					endedEarly: false,
					failure: expect.any(TimeoutError),
				});
			},
		);
	});

	describe("from a server that answers by hand", () => {
		let server: NatsConnection;
		let subject: string;
		let requests: Subscription;

		beforeAll(async () => {
			server = await connect({ servers: brokerUrl() });
		});

		afterAll(() => server.close());

		beforeEach(async () => {
			subject = createInbox();
			requests = server.subscribe(subject);
			await server.flush();
		});

		afterEach(() => requests.unsubscribe());

		async function sent(kind: PullKind) {
			const pull = pulls(kind, subject).pull({
				batch: 3,
				expiresMs: EXPIRES_MS,
			});
			const { value } = await requests[Symbol.asyncIterator]().next();
			const request: Msg = value;
			return { pull, request };
		}

		it.each([
			{
				kind: "waiting" as const,
				asks: { batch: 3, expires: nanos(EXPIRES_MS) },
			},
			{ kind: "ready" as const, asks: { batch: 3, no_wait: true } },
		])("asks a $kind pull's batch of the consumer", async ({ kind, asks }) => {
			const { pull, request } = await sent(kind);
			pull.stop();

			expect(request.json<unknown>()).toEqual(asks);
		});

		it("fails with the status the server refuses it with", async () => {
			const { pull, request } = await sent("waiting");
			request.respond("", { headers: headers(409, "Consumer Deleted") });

			expect(await rejectionOf(delivered(pull))).toEqual(
				new PullStatusError(409, "Consumer Deleted"),
			);
		});

		it.each([
			{ kind: "waiting" as const, withinMs: EXPIRES_MS + ANSWER_LATENESS_MS },
			{ kind: "ready" as const, withinMs: ANSWER_LATENESS_MS },
		])(
			"fails a $kind pull the server left unanswered for $withinMs ms, and no sooner",
			async ({ kind, withinMs }) => {
				const { pull } = await sent(kind);
				let ended = false;
				const ending = rejectionOf(delivered(pull)).finally(() => {
					ended = true;
				});

				clock.advance(withinMs - 1);
				await connection.flush();
				const endedEarly = ended;
				clock.advance(1);

				expect({ endedEarly, failure: await ending }).toEqual({
					endedEarly: false,
					failure: expect.any(TimeoutError),
				});
			},
		);

		it("ends without a failure when stopped", async () => {
			const { pull } = await sent("waiting");
			const bodies = delivered(pull);

			pull.stop();

			expect({ bodies: await bodies, timers: clock.pendingTimers }).toEqual({
				bodies: [],
				timers: 0,
			});
		});
	});
});
