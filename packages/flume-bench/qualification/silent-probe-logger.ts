import { ProbeLogger } from "@joaofnds/flume";

export class SilentProbeLogger implements ProbeLogger {
	info(): void {}
	warn(): void {}
	error(): void {}
}
