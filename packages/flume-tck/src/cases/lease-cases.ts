import {
	DeadlineExceededError,
	Event,
	EventHandler,
	SystemClock,
} from "@joaofnds/flume";
import {
	DEFAULT_MAX_ATTEMPTS,
	DEFAULT_PARKING_AGE_MS,
	FakeProbe,
	MIN_LEASE_MS,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { settingsOf } from "../record-entry";
import { latestRetryStartMs } from "../retry-curve";

const HANDLER_RUN_MS = 20_000;
const HANDLER_DEADLINE_MS = 10_000;
const LONG_LEASE_MS = 60_000;

interface Run {
	readonly deliveryCount: number;
	readonly abortedAtDeadline: boolean;
}

export const leaseCases = {
	"keeps a delivery from redelivery while its handler runs past the lease":
		async (fixture: ContractFixture) => {
			const clock = new SystemClock();
			const finished = fixture.collector<Event>();
			const app = fixture.instance();
			const handler = fixture.handler(async (event) => {
				await new Promise<void>((done) => clock.after(HANDLER_RUN_MS, done));
				finished.add(event);
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the handler finishes",
				() => finished.items.length === 1,
				{ afterMs: HANDLER_RUN_MS },
			);

			assertClaim({
				claim: "the event runs once, as attempt 1, through four leases",
				actual: handler.events.items.map((event) => event.deliveryCount),
				expected: [1],
			});
		},

	"holds a delivery for the lease its record holds, whatever lease the holder declares":
		async (fixture: ContractFixture) => {
			const clock = new SystemClock();
			const runs = fixture.collector<number>();
			const finished = fixture.collector<Event>();
			const handler: EventHandler = {
				async handle(event) {
					runs.add(event.deliveryCount);
					await new Promise<void>((done) => clock.after(HANDLER_RUN_MS, done));
					finished.add(event);
				},
			};
			const deploy = fixture.instance();
			deploy.topic(fixture.topic);
			deploy.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });
			await deploy.declare();
			const holder = fixture.instance();
			holder.topic(fixture.topic);
			holder.on(fixture.topic, "charge", handler, { leaseMs: LONG_LEASE_MS });
			await holder.start();
			await holder.emit(fixture.topic, 1);
			await fixture.poll(
				"the holder runs the delivery",
				() => runs.items.length === 1,
			);
			const other = fixture.instance();
			other.topic(fixture.topic);
			other.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });

			await other.start();

			await fixture.until(
				"the handler finishes",
				() => finished.items.length > 0,
				{ afterMs: HANDLER_RUN_MS },
			);

			assertClaim({
				claim:
					"the event runs once, as attempt 1, through four of the recorded leases",
				actual: runs.items,
				expected: [1],
			});
		},

	"aborts a handler at its deadline and hands its delivery back": async (
		fixture: ContractFixture,
	) => {
		const probe = new FakeProbe();
		const runs = fixture.collector<Run>();
		const handler: EventHandler = {
			async handle(event, { signal }) {
				if (event.deliveryCount === 1)
					await new Promise((aborted) =>
						signal.addEventListener("abort", aborted, { once: true }),
					);
				runs.add({
					deliveryCount: event.deliveryCount,
					abortedAtDeadline: signal.reason instanceof DeadlineExceededError,
				});
			},
		};
		const app = fixture.instance({ probe });
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", handler, {
			leaseMs: LONG_LEASE_MS,
			handlerDeadlineMs: HANDLER_DEADLINE_MS,
		});
		await app.start();

		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the handed-back delivery runs again",
			() => runs.items.length === 2,
			{
				afterMs:
					HANDLER_DEADLINE_MS +
					latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
			},
		);
		await fixture.poll(
			"the first attempt's failure is reported",
			() => probe.failedCalls.length > 0,
		);

		assertClaim({
			claim:
				"the first run is aborted at its deadline and the delivery runs again as attempt 2",
			actual: runs.items,
			expected: [
				{ deliveryCount: 1, abortedAtDeadline: true },
				{ deliveryCount: 2, abortedAtDeadline: false },
			],
		});
		assertClaim({
			claim:
				"the first attempt is reported failed with the deadline as its cause",
			actual: probe.failedCalls.map(({ error }) => error.name),
			expected: ["DeadlineExceededError"],
		});
	},

	"stores a 30 s lease in the entry of a subscription declared with none":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", fixture.handler());

			await app.declare();

			const [, entry] = await fixture.entries("charge");

			assertClaim({
				claim:
					"the subscription's entry holds the default settings, a lease of 30 s among them",
				actual: settingsOf(entry),
				expected: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: DEFAULT_MAX_ATTEMPTS,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
		},
};
