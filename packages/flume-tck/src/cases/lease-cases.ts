import { Event, MIN_LEASE_MS, SystemClock } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const HANDLER_RUN_MS = 20_000;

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
};
