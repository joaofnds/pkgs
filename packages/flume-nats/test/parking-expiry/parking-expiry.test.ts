import { afterEach, describe, expect, it } from "bun:test";
import {
	Flume,
	PermanentFailure,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { natsBroker } from "../../src/index";
import { brokerUrl } from "../broker-url";

const systemClock = new SystemClock();
const random = new SystemRandom();
/** The shortest parking age a subscription may declare. */
const PARKING_AGE_MS = 3_600_000;
const OBSERVED_FOR_MS = 65 * 60_000;
const SUBSCRIPTION = "receipt";

describe("NatsBroker parking expiry", () => {
	const flumes: Flume[] = [];

	afterEach(async () => {
		await Promise.all(flumes.splice(0).map((flume) => flume.stop()));
	});

	function parkedExpired(flume: Flume): number {
		return flume
			.status()
			.gaps.filter(({ subscription }) => subscription === SUBSCRIPTION)
			.reduce((count, gap) => count + gap.parkedExpired.count, 0);
	}

	it(
		"purges a parked message once its parking age passes and counts it as expired",
		async () => {
			const topic = `orders.${random.id()}`;
			const flume = new Flume({
				namespace: "parking-expiry",
				broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
			});
			flumes.push(flume);
			flume.topic(topic);
			flume.on(
				topic,
				SUBSCRIPTION,
				{
					handle: async () => {
						throw new PermanentFailure("the handler refuses every event");
					},
				},
				{ parkingAgeMs: PARKING_AGE_MS },
			);
			await flume.start();
			const emittedAt = performance.now();
			await flume.emit(topic, { order: 1 });
			await pollUntil(
				"the event is parked",
				async () =>
					(await flume.parked(topic, SUBSCRIPTION, { limit: 1 })).length === 1,
				10_000,
				systemClock,
			);

			await pollUntil(
				"the sweep counts the parked message as expired",
				() => parkedExpired(flume) > 0,
				OBSERVED_FOR_MS,
				systemClock,
			);

			const expiredAfterMs = performance.now() - emittedAt;
			console.log(
				`parked message counted as expired ${Math.round(expiredAfterMs / 1_000)} s after its emit`,
			);
			expect({
				expiredAfterItsAge: expiredAfterMs >= PARKING_AGE_MS,
				parkedExpired: parkedExpired(flume),
				parked: await flume.parked(topic, SUBSCRIPTION, { limit: 1 }),
			}).toEqual({ expiredAfterItsAge: true, parkedExpired: 1, parked: [] });
		},
		OBSERVED_FOR_MS + 60_000,
	);
});
