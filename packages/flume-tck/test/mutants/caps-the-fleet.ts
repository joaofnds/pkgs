import { Broker } from "@joaofnds/flume/adapter";
import { TappedBroker } from "@joaofnds/flume-test-support";
import { FleetSeats } from "./fleet-seats";

export function capsTheFleet(healthy: Broker, seats: FleetSeats): Broker {
	return new TappedBroker(healthy, {
		handling: async (_msg, handle) => {
			await seats.take();
			try {
				await handle();
			} finally {
				seats.free();
			}
		},
	});
}
