import { Clock, Flume, Probe, Random } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

import { natsBroker } from "../../src/index";
import { NatsBrokerOptions } from "../../src/nats-broker-options";
import { brokerUrl } from "../broker-url";

export interface FlumeSettings {
	readonly broker?: Partial<NatsBrokerOptions>;
	readonly probe?: Probe;
	readonly clock?: Clock;
	readonly random?: Random;
	readonly publishDeadlineMs?: number;
}

export class OpenedFlumes implements AsyncDisposable {
	private readonly opened: Flume[] = [];

	open({
		broker,
		probe = new FakeProbe(),
		...options
	}: FlumeSettings = {}): Flume {
		return this.adopt(
			new Flume({
				namespace: "billing",
				broker: natsBroker({ servers: [brokerUrl()], replicas: 1, ...broker }),
				probe,
				...options,
			}),
		);
	}

	adopt(flume: Flume): Flume {
		this.opened.push(flume);
		return flume;
	}

	async stop(): Promise<void> {
		await Promise.all(this.opened.splice(0).map((flume) => flume.stop()));
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}
}
