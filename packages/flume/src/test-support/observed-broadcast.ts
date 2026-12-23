import { Subscription, SubscriptionAddress, Topic } from "../index";
import { InstancePosition, PositionActivity } from "../ports/retention-sweep";
import { FakeServer } from "../testing/fake-server";
import { recordSubscription } from "./record-subscription";
import { RecordingRetentionSweep } from "./recording-retention-sweep";
import { SweepingInstance } from "./sweeping-instance";
import { windowSettings } from "./window-settings";

interface ObservedBroadcastProps {
	readonly subscription: Subscription;
	readonly sweeping: SweepingInstance;
	readonly store: RecordingRetentionSweep;
	readonly server: FakeServer;
	readonly maxAgeMs: number;
}

export class ObservedBroadcast {
	readonly gone: InstancePosition;

	constructor(private readonly props: ObservedBroadcastProps) {
		this.gone = {
			subscription: new SubscriptionAddress(props.subscription),
			instanceId: "00000000000000bb",
		};
	}

	sweepWhile({
		activity = () => ({ kind: "marked", mark: "1700000000000" }),
		connection = () => "first",
		instanceIds = [this.gone.instanceId],
		declaredAs = this.props.subscription,
		alsoSweeping = [],
	}: {
		readonly activity?: () => PositionActivity;
		readonly connection?: () => string;
		readonly instanceIds?: readonly string[];
		readonly declaredAs?: Subscription;
		readonly alsoSweeping?: readonly Topic[];
	} = {}): void {
		const { subscription, sweeping, store, server, maxAgeMs } = this.props;
		const sweeper = sweeping.sweeper(0);

		recordSubscription(server, declaredAs);
		store.showPositions(() => ({
			connection: connection(),
			positions: instanceIds.map((instanceId) => ({
				...this.gone,
				instanceId,
				activity: activity(),
			})),
		}));

		sweeper.govern(
			windowSettings(maxAgeMs, [subscription.topic, ...alsoSweeping]),
		);
		sweeper.start();
	}
}
