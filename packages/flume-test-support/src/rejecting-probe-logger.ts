import { ProbeLogger } from "@joaofnds/flume";

export class RejectingProbeLogger implements ProbeLogger {
	async info(): Promise<void> {
		throw new Error("logger unavailable");
	}

	async warn(): Promise<void> {
		throw new Error("logger unavailable");
	}

	async error(): Promise<void> {
		throw new Error("logger unavailable");
	}
}
