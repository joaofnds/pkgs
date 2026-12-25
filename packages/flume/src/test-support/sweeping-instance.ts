import { RetentionSweeper } from "../application/retention-sweeper";
import { ServerClock } from "../application/server-clock";
import { Topic } from "../index";
import { ParkedExpiry, SweptGap } from "../ports/retention-sweep";
import { TopologyEntryAddress } from "../ports/topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServerState } from "../testing/fake-server-state";
import {
	FakeTopologyStore,
	TopologyGuards,
	UNGUARDED,
} from "../testing/fake-topology-store";
import { fakeInstance } from "./fake-instance";
import { RecordingRetentionSweep } from "./recording-retention-sweep";
import { windowSettings } from "./window-settings";

interface SweepingInstanceProps {
	readonly clock: FakeClock;
	readonly store: RecordingRetentionSweep;
	readonly server: FakeServerState;
}

export class SweepingInstance {
	static readonly ID = "00000000000000aa";
	static readonly SERVER_AHEAD_MS = 5_000;
	readonly failures: { readonly topic: Topic; readonly cause: unknown }[] = [];
	readonly counted: SweptGap[] = [];
	readonly expired: ParkedExpiry[] = [];
	private guards: TopologyGuards = UNGUARDED;

	constructor(private readonly props: SweepingInstanceProps) {}

	failEntryReadsOf(kind: TopologyEntryAddress["kind"], cause: Error): void {
		this.guards = {
			...UNGUARDED,
			entryRead: async (address) => {
				if (address.kind === kind) throw cause;
			},
		};
	}

	holdTopologyDeletes(): () => void {
		const released = Promise.withResolvers<void>();

		this.guards = { ...UNGUARDED, write: () => released.promise };

		return () => released.resolve();
	}

	sweeper(fraction = 0.5): RetentionSweeper {
		const { clock, store, server } = this.props;
		return new RetentionSweeper({
			instanceId: SweepingInstance.ID,
			store,
			clock,
			random: new FakeRandom(fraction),
			serverClock: new ServerClock(
				{
					serverTime: async () =>
						clock.now().getTime() + SweepingInstance.SERVER_AHEAD_MS,
				},
				clock,
			),
			topology: new FakeTopologyStore(server, fakeInstance(clock), this.guards),
			failed: (topic, cause) => this.failures.push({ topic, cause }),
			counted: (gap) => this.counted.push(gap),
			expired: (expiry) => this.expired.push(expiry),
		});
	}

	sweepOrdersKeptFor(maxAgeMs: number): RetentionSweeper {
		const sweeper = this.sweeper(0);

		sweeper.govern(windowSettings(maxAgeMs));
		sweeper.start();

		return sweeper;
	}
}
