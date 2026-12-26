import { Clock, Codec, Flume, JsonCodec } from "@joaofnds/flume";
import { Broker, FlumeInstance } from "@joaofnds/flume/adapter";
import { FakeProbe } from "@joaofnds/flume/testing";

import { DeleteHold } from "../delete-hold";
import { HolderPause } from "../holder-pause";
import { ParkHold } from "../park-hold";
import { BrokerServer } from "../profile";
import { ServerTimeAhead } from "../server-time-ahead";
import { SweepRendezvous } from "../sweep-rendezvous";
import { SweepTurns } from "../sweep-turns";
import { CaseNames, NAMESPACE } from "./case-names";

export interface InstanceOptions {
	readonly clock?: Clock;
	readonly codec?: Codec;
	readonly namespace?: string;
	readonly probe?: FakeProbe;
	readonly pause?: HolderPause;
	readonly parks?: ParkHold;
	readonly deletes?: DeleteHold;
	readonly sweeps?: SweepRendezvous;
	readonly turns?: SweepTurns;
	readonly serverTime?: ServerTimeAhead;
	readonly deduplication?: boolean;
	readonly stopDeadlineMs?: number;
}

export interface LosingInstance {
	readonly app: Flume;
	readonly readAgainWithinMs: number;
}

export class CaseInstances {
	private readonly instances: Flume[] = [];

	constructor(
		private readonly server: BrokerServer,
		private readonly names: CaseNames,
	) {}

	opened(options: InstanceOptions): Flume {
		return this.through(
			(instance) =>
				options.deduplication
					? this.server.deduplicating(instance)
					: this.server.broker(instance),
			options,
		);
	}

	async refusingAcknowledgements(options: InstanceOptions): Promise<Flume> {
		return this.through(await this.server.refusingAcknowledgements(), options);
	}

	async losingADelivery(
		name: string,
		options: InstanceOptions,
	): Promise<LosingInstance> {
		const lost = await this.server.losingADelivery(
			this.names.subscription(name),
		);
		return {
			app: this.through(lost.broker, options),
			readAgainWithinMs: lost.readAgainWithinMs,
		};
	}

	stop(): Promise<PromiseSettledResult<void>[]> {
		return Promise.allSettled(this.instances.map((app) => app.stop()));
	}

	private through(
		connect: (instance: FlumeInstance) => Broker,
		options: InstanceOptions,
	): Flume {
		const layers = [
			options.pause,
			options.parks,
			options.deletes,
			options.sweeps,
			options.turns,
			options.serverTime,
		];

		const app = new Flume({
			namespace: options.namespace ?? NAMESPACE,
			broker: (instance) =>
				layers.reduce(
					(broker, layer) => layer?.broker(broker) ?? broker,
					connect(instance),
				),
			codec: options.codec ?? new JsonCodec(),
			clock: options.clock ?? this.server.clock,
			random: this.server.random,
			probe: options.probe ?? new FakeProbe(),
			stopDeadlineMs: options.stopDeadlineMs,
		});

		this.instances.push(app);

		return app;
	}
}
