import { Broker } from "@joaofnds/flume/adapter";

import { EVERY_PARKED } from "../every-parked";
import { BrokerServer } from "../profile";
import { ConditionWait } from "../wait";
import { CaseNames } from "./case-names";
import { DirectBrokers } from "./direct-brokers";

export class ParkingControl {
	private readonly refusals: (() => Promise<void>)[] = [];

	constructor(
		private readonly server: BrokerServer,
		private readonly direct: DirectBrokers,
		private readonly names: CaseNames,
		private readonly wait: ConditionWait,
	) {}

	async count(name: string): Promise<number> {
		return this.countThrough(await this.direct.broker(), name);
	}

	async countThrough(broker: Broker, name: string): Promise<number> {
		const parked = await this.wait.within(
			`the parking of ${name} is listed`,
			(signal) =>
				broker.parking.list(
					this.names.subscription(name),
					EVERY_PARKED,
					signal,
				),
		);

		return parked.length;
	}

	store(name: string, record: Uint8Array): Promise<void> {
		return this.server.storeParkedRecord(this.names.subscription(name), record);
	}

	delete(name: string): Promise<void> {
		return this.server.deleteParking(this.names.subscription(name));
	}

	async refuseWrites(name: string): Promise<() => Promise<void>> {
		const allow = await this.server.refuseParkingWrites(
			this.names.subscription(name),
		);
		let allowing: Promise<void> | undefined;
		const allowOnce = () => {
			allowing ??= allow();
			return allowing;
		};

		this.refusals.push(allowOnce);

		return allowOnce;
	}

	allowWrites(): Promise<PromiseSettledResult<void>[]> {
		return Promise.allSettled(this.refusals.map((allow) => allow()));
	}
}
