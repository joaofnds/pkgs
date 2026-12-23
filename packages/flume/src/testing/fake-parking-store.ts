import { SubscriptionAddress } from "../domain/subscription-address";
import { Clock } from "../ports/clock";
import {
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
} from "../ports/parking-store";
import { FakeConnection } from "./fake-connection";
import { FakeServerState } from "./fake-server-state";
import { pendingUntil } from "./pending-until";

export class FakeParkingStore implements ParkingStore {
	private holding = false;

	constructor(
		private readonly server: FakeServerState,
		private readonly connection: FakeConnection,
		private readonly clock: Clock,
	) {}

	hold(): void {
		this.holding = true;
	}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
	): Promise<readonly ParkedEntry[]> {
		await this.answered();

		return this.server.parkedEntries(subscription, page);
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
	): Promise<RedriveOutcome> {
		await this.answered();

		return this.server.redrive(
			subscription,
			page,
			rules,
			this.server.nowMs(this.clock),
		);
	}

	private async answered(): Promise<void> {
		this.connection.requireReadable();

		if (this.holding) await pendingUntil(this.connection.untilClosed);
	}
}
