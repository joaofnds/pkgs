import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	ConsumerLifetime,
	DeliveryMode,
	JsonCodec,
	RetryPolicy,
	ServerClock,
	Subscription,
	Topic,
	Worker,
} from "../index";
import { FakeClock, FakeProbe, FakeRandom, RecordingHandler } from "../testing";

function subscription(name, handler = new RecordingHandler()) {
	return new Subscription({
		topic: new Topic("jobs"),
		namespace: "billing",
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
			const clock = new FakeClock();
			const run = new Worker(
				{ prepare: async (sub) => handles[sub.name] },
				new JsonCodec(),
				clock,
				new ServerClock({ serverTime: async () => 0 }, clock),
				new FakeRandom(),
				probe,
				() => {},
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

				expect(await reported).toEqual({
					name: "TypeError",
					message:
						'onConsumerEnded must return "stop", "isolate" or nothing, synchronously',
				});
			});

			it("contains the rejection and keeps a healthy sibling running", async () => {
				const { handles, reported, sibling } =
					await startedWithRejectingPolicy();

				handles.a.lifetime.fail("refused");
				await reported;

				expect(sibling.state.status).toBe("running");
			});
		});
	});
});
