import { Subscription, SubscriptionAddress } from "../adapter";
import { RetentionSweeper } from "../application/retention-sweeper";
import { Topic } from "../index";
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

const IDLE_JUST_NOW: PositionActivity = { kind: "idle", idleMs: 0 };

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
		positions = [this.gone],
		stillRead = [],
		declaredAs = this.props.subscription,
		alsoSweeping = [],
	}: {
		readonly activity?: () => PositionActivity;
		readonly connection?: () => string;
		readonly positions?: readonly InstancePosition[];
		readonly stillRead?: readonly InstancePosition[];
		readonly declaredAs?: Subscription;
		readonly alsoSweeping?: readonly Topic[];
	} = {}): RetentionSweeper {
		const { subscription, sweeping, store, server, maxAgeMs } = this.props;
		const sweeper = sweeping.sweeper(0);

		recordSubscription(server, declaredAs);
		store.showPositions(() => ({
			connection: connection(),
			positions: [
				...positions.map((position) => ({ ...position, activity: activity() })),
				...stillRead.map((position) => ({
					...position,
					activity: IDLE_JUST_NOW,
				})),
			],
		}));

		sweeper.govern(
			windowSettings(maxAgeMs, [subscription.topic, ...alsoSweeping]),
		);
		sweeper.start();

		return sweeper;
	}
}
