import { FakeBroker } from "../testing/fake-broker";
import { HeldPositionStore } from "./held-position-store";
import { RecordingRetentionSweep } from "./recording-retention-sweep";

export class RecoveringBroker extends FakeBroker {
	override readonly topology = new HeldPositionStore(
		this.server,
		this.instance,
	);
	private readonly sweep = new RecordingRetentionSweep();

	override get retention(): RecordingRetentionSweep {
		return this.sweep;
	}
}
