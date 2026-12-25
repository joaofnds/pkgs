import { SubscriptionAddress } from "../domain/subscription-address";
import {
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
} from "../ports/parking-store";
import { TopologyStore } from "../ports/topology-store";
import { admitParking } from "./parking-admission";
import { redriveRulesFor } from "./redrive-rules";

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

		admitParking(address, { topic, subscription });

		return this.parking.list(address, page, signal);
	}

	redrive(
		address: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		return this.parking.redrive(
			address,
			page,
			redriveRulesFor(address),
			signal,
		);
	}
}
