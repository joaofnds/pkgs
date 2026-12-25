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
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		await this.answered(signal);

		return this.server.parkedEntries(subscription, page);
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		await this.answered(signal);

		return this.server.redrive(
			subscription,
			page,
			rules,
			this.clock.now().getTime(),
		);
	}

	private async answered(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		this.connection.requireReadable();

		if (this.holding) {
			await pendingUntil(
				AbortSignal.any([this.connection.untilClosed, signal]),
			);
		}
	}
}
