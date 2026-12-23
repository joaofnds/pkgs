import { Probe } from "@joaofnds/flume";

export class SilentProbe implements Probe {
	published(): void {}
	publishFailed(): void {}
	handled(): void {}
	failed(): void {}
	ackFailed(): void {}
	parked(): void {}
	parkFailed(): void {}
}
