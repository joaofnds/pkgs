import { afterEach, describe } from "bun:test";
import {
	Broker,
	ManifestSubscription,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { ContractFixture } from "./contract-fixture";
import {
	registerDeliveryBoundaryTests,
	registerDeliveryTests,
	registerFlumeDeliveryTests,
	registerParkingTests,
	registerStartFromTests,
} from "./delivery-contract";
import {
	registerConsumerLifecycleTests,
	registerWorkerLifecycleTests,
} from "./lifecycle-contract";
import {
	registerDeadLetterIsolationTests,
	registerDeadLetterTests,
	registerRedeliveryTests,
	registerRedriveTests,
} from "./redelivery-contract";
import {
	registerBroadcastTests,
	registerCompetingTests,
	registerFacadeBroadcastTests,
	registerSubscriptionTests,
} from "./routing-contract";

export interface BrokerCapabilities {
	// redelivers a nacked / unacked message with an incremented delivery count.
	// Gates the retry and dead-letter behaviors (a fresh delivery is always
	// attempt 1, so dead-lettering only happens once a redelivery exceeds the cap).
	readonly redelivery: boolean;
	// a startFrom:"beginning" subscription replays events published before it.
	readonly startFromBeginning: boolean;
	// DeliveryMode.Broadcast gives every instance its own copy of every event.
	readonly broadcast: boolean;
	// Replays a parked event to its intended member.
	readonly redrive: boolean;
}

export interface MakeBrokerOptions {
	readonly manifest: TopologyManifest;
	/** Selects credentials for this member while leaving the broker instance option unset. */
	readonly broadcastMember?: ManifestSubscription;
	// distinct identity within a competing group (drives the competing-consumers test).
	readonly consumerName?: string;
	// distinct identity for a broadcast group (drives the broadcast test).
	readonly instanceId?: string;
}

export interface RedriveOutcome {
	readonly redriven: number;
	readonly skipped: number;
}

export interface BrokerContractOptions<B extends Broker> {
	makeBroker(options: MakeBrokerOptions): Promise<B>;
	closeBroker(broker: B): Promise<void>;
	provisionTopology?(manifest: TopologyManifest): Promise<void>;
	provisionSubscription?(
		manifest: TopologyManifest,
		member: ManifestSubscription,
	): Promise<void>;
	readParking?(
		manifest: TopologyManifest,
		topic: Topic,
	): Promise<readonly Uint8Array[]>;
	readonly capabilities: BrokerCapabilities;
	redrive?(manifest: TopologyManifest, parking: Topic): Promise<RedriveOutcome>;
	// Namespace for facade subscriptions. Defaults to "tck".
	readonly namespace?: string;
	// how long a test waits before concluding nothing further will arrive; defaults
	// to 250. An adapter whose redelivery window is longer must raise it above that
	// window, or the quiet-window assertions cannot see a missing ack.
	readonly quietWindowMs?: number;
	// maximum wait for an expected delivery, defaults to 5000.
	readonly deliveryTimeoutMs?: number;
}

export function brokerContractTests<B extends Broker>(
	name: string,
	options: BrokerContractOptions<B>,
): void {
	const { capabilities, redrive } = options;
	if (capabilities.redrive && !redrive) {
		throw new Error(
			"capabilities.redrive is true but no redrive() hook was provided",
		);
	}

	describe(`broker contract: ${name}`, () => {
		const fixture = new ContractFixture(options);
		afterEach(() => fixture.close(), 30_000);

		registerDeliveryTests(fixture);
		registerParkingTests(fixture);
		registerDeliveryBoundaryTests(fixture);
		registerFlumeDeliveryTests(fixture);
		registerWorkerLifecycleTests(fixture);
		registerConsumerLifecycleTests(fixture);
		registerCompetingTests(fixture);
		registerSubscriptionTests(fixture);
		if (capabilities.startFromBeginning) registerStartFromTests(fixture);
		if (capabilities.broadcast) {
			registerFacadeBroadcastTests(fixture);
			registerBroadcastTests(fixture);
		}
		if (capabilities.redelivery) {
			registerRedeliveryTests(fixture);
			registerDeadLetterTests(fixture);
			registerDeadLetterIsolationTests(fixture);
		}
		if (capabilities.redrive && redrive) registerRedriveTests(fixture, redrive);
	});
}
