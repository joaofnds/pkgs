import { Event, EventHandler } from "@joaofnds/flume";

import { Collector } from "../collector";
import { Gate } from "../gate";
import { declines } from "./declines";
import { fails } from "./fails";

type Ending = "succeeds" | "fails" | "parks";

export interface HolderRun {
	readonly holder: "paused" | "claiming";
	readonly eventId: string;
	readonly deliveryCount: number;
}

export class GatedHolder implements EventHandler {
	private ending: Ending = "succeeds";

	constructor(
		private readonly holder: HolderRun["holder"],
		private readonly runs: Collector<HolderRun>,
		private readonly released: Gate,
	) {}

	async handle({ id, deliveryCount }: Event): Promise<void> {
		this.runs.add({ holder: this.holder, eventId: id, deliveryCount });
		await this.released.passed;

		if (this.ending === "fails") await fails();

		if (this.ending === "parks") await declines();
	}

	finish(ending: Ending): void {
		this.ending = ending;
		this.released.open();
	}
}
