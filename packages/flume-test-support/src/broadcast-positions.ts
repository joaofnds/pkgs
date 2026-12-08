import { InstancePosition } from "@joaofnds/flume";

/** Reads the broker apart from flume, to tell whether an instance's broadcast position exists. */
export interface BroadcastPositions {
	has(position: InstancePosition): Promise<boolean>;
}
