import { SubscriptionAddress } from "../domain/subscription-address";
import {
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
} from "../ports/parking-store";
import { TopologyStore } from "../ports/topology-store";
import { admitParking } from "./parking-admission";
import { redriveRules } from "./redrive-rules";

export class SubscriptionParking {
	constructor(
		private readonly parking: ParkingStore,
		private readonly topology: TopologyStore,
	) {}

	async list(
		address: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		const [topic, subscription] = await Promise.all([
			this.topology.readEntry({ kind: "topic", topic: address.topic }),
			this.topology.readEntry({ kind: "subscription", subscription: address }),
		]);

		admitParking({ topic, subscription });

		return this.parking.list(address, page, signal);
	}

	async redrive(
		address: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		const skipped: ParkedEntry[] = [];
		let moved = 0;
		let after = page.after;

		while (moved < page.limit) {
			const batch = await this.parking.redrive(
				address,
				{ limit: page.limit - moved, after },
				redriveRules,
				signal,
			);

			moved += batch.moved;
			skipped.push(...batch.skipped);

			if (batch.last === undefined) break;

			after = batch.last;
		}

		return { moved, skipped };
	}
}
