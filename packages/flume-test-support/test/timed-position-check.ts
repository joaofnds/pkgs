import { FakeClock } from "@joaofnds/flume/testing";

import { FailoverControls } from "../src/failover-scenario";
import { FailoverDrill } from "./failover-drill";
import { tappingHolderObservations } from "./tapping-holder-observations";

export class TimedPositionCheck {
	readonly controls: Pick<FailoverControls, "broker" | "positions">;
	private readonly observedAtMs: number[] = [];
	private observedBeforeCheckMs = 0;

	constructor(drill: FailoverDrill, clock: FakeClock) {
		this.controls = {
			broker: tappingHolderObservations(drill, (read) => {
				this.observedAtMs.push(clock.monotonicNow());
				return read();
			}),
			positions: {
				has: (position) => {
					this.observedBeforeCheckMs =
						Math.max(...this.observedAtMs) - Math.min(...this.observedAtMs);
					return drill.controls.positions.has(position);
				},
			},
		};
	}

	get observedForMs(): number {
		return this.observedBeforeCheckMs;
	}
}
