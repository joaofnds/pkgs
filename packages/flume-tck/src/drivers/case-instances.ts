import {
	Broker,
	Clock,
	Codec,
	Flume,
	FlumeInstance,
	JsonCodec,
	Random,
} from "@joaofnds/flume";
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
		private readonly props: {
			readonly server: BrokerServer;
			readonly names: CaseNames;
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	connected(options: InstanceOptions): Flume {
		const { server } = this.props;

		return this.through(
			(instance) =>
				options.deduplication
					? server.deduplicating(instance)
					: server.broker(instance),
			options,
		);
	}

	async refusingAcknowledgements(options: InstanceOptions): Promise<Flume> {
		return this.through(
			await this.props.server.refusingAcknowledgements(),
			options,
		);
	}

	async losingADelivery(
		name: string,
		options: InstanceOptions,
	): Promise<LosingInstance> {
		const { server, names } = this.props;
		const lost = await server.losingADelivery(names.subscription(name));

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
			clock: options.clock ?? this.props.clock,
			random: this.props.random,
			probe: options.probe ?? new FakeProbe(),
			stopDeadlineMs: options.stopDeadlineMs,
		});

		this.instances.push(app);

		return app;
	}
}
