import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	ConsumerLifetime,
	DeliveryMode,
	Envelope,
	EventId,
	JsonCodec,
	RetryPolicy,
	Subscription,
	Topic,
	Worker,
} from "../index";
import {
	FakeBroker,
	FakeClock,
	FakeProbe,
	FakeRandom,
	RecordingHandler,
} from "../testing";

function subscription(name, handler = new RecordingHandler()) {
	return new Subscription({
		topic: new Topic("jobs"),
		name,
		handler,
		retry: new RetryPolicy({ maxAttempts: 2 }),
		delivery: DeliveryMode.Competing,
	});
}

function handle() {
	const lifetime = new ConsumerLifetime("starting");
	return {
		lifetime,
		async activate() {
			lifetime.resume();
		},
		async stop() {},
	};
}

describe(Worker, () => {
	describe("under a JavaScript host", () => {
		let runs;

		beforeEach(() => {
			runs = [];
		});

		afterEach(async () => {
			await Promise.allSettled(runs.map((run) => run.stop()));
		});

		async function startedWithRejectingPolicy() {
			const handles = { a: handle(), b: handle() };
			const reported = Promise.withResolvers();
			const probe = Object.assign(new FakeProbe(), {
				policyFailed: (cause) => reported.resolve(cause),
			});
			const run = new Worker(
				{ prepare: async (sub) => handles[sub.name] },
				new JsonCodec(),
				new FakeClock(),
				new FakeRandom(),
				probe,
				async () => {
					throw new Error("unexpected async policy");
				},
			);
			runs.push(run);
			run.register(subscription("a"));
			const sibling = run.register(subscription("b"));
			await run.start();
			return { handles, reported: reported.promise, sibling };
		}

		describe("when the end policy returns a rejected promise", () => {
			it("reports the policy as returning no synchronous action", async () => {
				const { handles, reported } = await startedWithRejectingPolicy();

				handles.a.lifetime.fail("refused");

				expect(await reported).toMatchObject({ name: "TypeError" });
			});

			it("contains the rejection and keeps a healthy sibling running", async () => {
				const { handles, reported, sibling } =
					await startedWithRejectingPolicy();

				handles.a.lifetime.fail("refused");
				await reported;

				expect(sibling.state.status).toBe("running");
			});
		});

		it("invokes the handler method read at registration", async () => {
			let reads = 0;
			let calls = 0;
			const changing = {
				get handle() {
					reads++;
					return reads === 1
						? async () => {
								calls++;
							}
						: undefined;
				},
			};
			const broker = new FakeBroker();
			const sub = subscription("snapshot", changing);
			const run = new Worker(
				broker,
				new JsonCodec(),
				new FakeClock(),
				new FakeRandom(),
				new FakeProbe(),
			);
			runs.push(run);
			run.register(sub);
			await run.start();
			const body = new Envelope({
				id: new EventId({ producer: "fixture", value: "event" }),
				dispatchedAt: new Date(0),
				payload: new JsonCodec().encode("job"),
			}).toBytes();

			await broker.deliverFresh(sub, { id: "1", body });

			expect({ calls, reads }).toEqual({ calls: 1, reads: 1 });
		});
	});
});
