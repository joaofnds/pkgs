import { WatchingConnection } from "../watching-connection";

export class RecordingConnection implements WatchingConnection {
	readonly isReady = true;
	private readonly refusals: Error[] = [];

	constructor(private readonly events: string[] = []) {}

	refuseNextUnwatch(refusal: Error): void {
		this.refusals.push(refusal);
	}

	async unwatch(): Promise<void> {
		const refusal = this.refusals.shift();
		if (refusal !== undefined) throw refusal;

		this.events.push("unwatched");
	}
}
