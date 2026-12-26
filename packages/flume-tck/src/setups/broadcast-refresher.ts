import { DeliveryMode, Event, Flume, Retention } from "@joaofnds/flume";
import { RetryPolicy } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";

export const BROADCAST_ATTEMPTS = 3;

type RefresherOptions = Omit<InstanceOptions, "probe">;

export class BroadcastRefresher {
	readonly app: Flume;
	readonly handler: CollectingHandler;
	readonly probe = new FakeProbe();

	private constructor(
		private readonly fixture: ContractFixture,
		react: (event: Event) => Promise<void>,
		options: RefresherOptions,
	) {
		this.app = fixture.instance({ ...options, probe: this.probe });
		this.handler = fixture.handler(react);
	}

	static async start(
		fixture: ContractFixture,
		react: (event: Event) => Promise<void>,
		{
			retention,
			...options
		}: RefresherOptions & { readonly retention?: Retention } = {},
	): Promise<BroadcastRefresher> {
		const refresher = new BroadcastRefresher(fixture, react, options);

		refresher.app.topic(fixture.topic, { retention });
		refresher.app.on(fixture.subscription("refresh-cache"), refresher.handler, {
			delivery: DeliveryMode.Broadcast,
			leaseMs: MIN_LEASE_MS,
			retry: new RetryPolicy({ maxAttempts: BROADCAST_ATTEMPTS }),
			slots: 2,
		});
		await refresher.app.start();

		return refresher;
	}

	get outcome() {
		return {
			runs: this.handler.deliveryCounts,
			dropped: this.probe.droppedCalls.map(({ cause }) => cause),
			counted: this.app.status().subscriptions.map(({ dropped }) => dropped),
		};
	}

	untilDropped(options?: { readonly afterMs: number }): Promise<void> {
		return this.fixture.poll(
			"the delivery is dropped",
			() => this.probe.droppedCalls.length > 0,
			options,
		);
	}
}
