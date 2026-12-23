import { Collector } from "../collector";
import { Gate } from "../gate";
import { HolderPause } from "../holder-pause";
import { ParkHold } from "../park-hold";
import { PositionDeleteHold } from "../position-delete-hold";
import { SweepRendezvous } from "../sweep-rendezvous";
import { SweepTurns } from "../sweep-turns";
import { ConditionWait } from "../wait";

export class Holds {
	private readonly releases: (() => void)[] = [];

	constructor(private readonly wait: ConditionWait) {}

	gate(): Gate {
		const gate = new Gate();

		this.releases.push(() => gate.open());

		return gate;
	}

	pause(): HolderPause {
		const pause = new HolderPause({
			extensions: new Collector(this.wait),
			handBacks: new Collector(this.wait),
			parks: new Collector(this.wait),
			deliveries: new Collector(this.wait),
		});

		this.releases.push(() => pause.resume());

		return pause;
	}

	parks(): ParkHold {
		const hold = new ParkHold(new Collector(this.wait));

		this.releases.push(() => hold.release());

		return hold;
	}

	positionDeletes(): PositionDeleteHold {
		const hold = new PositionDeleteHold(new Collector(this.wait));

		this.releases.push(() => hold.release());

		return hold;
	}

	sweepRendezvous(parties: number): SweepRendezvous {
		return new SweepRendezvous(parties, new Collector(this.wait));
	}

	sweepTurns(): SweepTurns {
		return new SweepTurns(new Collector(this.wait));
	}

	release(): void {
		for (const release of this.releases) release();
	}
}
