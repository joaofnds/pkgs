import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	ConsumerLifetime,
	DeliveryMode,
	JsonCodec,
	RetryPolicy,
	Subscription,
	Topic,
	Worker,
} from "../index";
import { FakeClock, FakeProbe, RecordingHandler } from "../testing";

function subscription(name) {
	return new Subscription({
		topic: new Topic("jobs"),
		name,
		handler: new RecordingHandler(),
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

function afterRejectionTracking() {
	return new Promise((resolve) => setImmediate(resolve));
}

describe("Worker under a JavaScript host", () => {
	let runs;

	beforeEach(() => {
		runs = [];
	});

	afterEach(async () => {
		await Promise.allSettled(runs.map((run) => run.stop()));
	});

	it("contains a rejected promise its end policy returns and keeps a healthy sibling running", async () => {
		const handles = { a: handle(), b: handle() };
		const reported = Promise.withResolvers();
		const probe = Object.assign(new FakeProbe(), {
			policyFailed: (cause) => reported.resolve(cause),
		});
		const run = new Worker(
			{ prepare: async (sub) => handles[sub.name] },
			new JsonCodec(),
			new FakeClock(),
			probe,
			async () => {
				throw new Error("unexpected async policy");
			},
		);
		runs.push(run);
		run.register(subscription("a"));
		const sibling = run.register(subscription("b"));
		await run.start();

		handles.a.lifetime.fail("refused");
		const cause = await reported.promise;
		await afterRejectionTracking();

		expect(cause).toMatchObject({ name: "TypeError" });
		expect(sibling.state.status).toBe("running");
	});
});
