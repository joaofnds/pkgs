import { afterEach, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { OpenedFlumes } from "../support/opened-flumes";
import { parkedExpired } from "../support/parked-expired";
import { ParkingHandler } from "../support/parking-handler";

const systemClock = new SystemClock();
const random = new SystemRandom();
const PARKING_AGE_MS = 3_600_000;
const OBSERVED_FOR_MS = 65 * 60_000;
const SUBSCRIPTION = "receipt";

describe("NatsBroker parking expiry", () => {
	const flumes = new OpenedFlumes();

	afterEach(() => flumes.stop());

	it(
		"purges a parked message once its parking age passes and counts it as expired",
		async () => {
			const topic = `orders.${random.id()}`;
			const flume = flumes.open();
			flume.topic(topic);
			flume.on({ topic, subscription: SUBSCRIPTION }, new ParkingHandler(), {
				parkingAgeMs: PARKING_AGE_MS,
			});
			await flume.start();
			const emittedAt = systemClock.monotonicNow();
			await flume.emit(topic, { order: 1 });
			await pollUntil(
				"the event is parked",
				async () =>
					(
						await flume.parked(
							{ topic, subscription: SUBSCRIPTION },
							{ limit: 1 },
						)
					).length === 1,
				10_000,
				systemClock,
			);

			await pollUntil(
				"the sweep counts the parked message as expired",
				() => parkedExpired(flume, SUBSCRIPTION) > 0,
				OBSERVED_FOR_MS,
				systemClock,
			);

			const expiredAfterMs = systemClock.monotonicNow() - emittedAt;
			console.log(
				`parked message counted as expired ${Math.round(expiredAfterMs / 1_000)} s after its emit`,
			);

			expect({
				expiredAfterItsAge: expiredAfterMs >= PARKING_AGE_MS,
				parkedExpired: parkedExpired(flume, SUBSCRIPTION),
				parked: await flume.parked(
					{ topic, subscription: SUBSCRIPTION },
					{ limit: 1 },
				),
			}).toEqual({ expiredAfterItsAge: true, parkedExpired: 1, parked: [] });
		},
		OBSERVED_FOR_MS + 60_000,
	);
});
