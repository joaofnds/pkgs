import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { untilAborted } from "../mechanism/until-aborted";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { FakeConnection } from "./fake-connection";
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";

export class StopFaults {
	readonly hold = new InjectedHold();
	readonly stops = new InjectedError();
	readonly readEnds = new InjectedError();

	constructor(private readonly connection: FakeConnection) {}

	reportReadEnd(lifetime: ConsumerLifetime): void {
		const refusal = this.readEnds.maybeError();
		if (refusal !== undefined) lifetime.readFailed(refusal);
	}

	async answered(): Promise<void> {
		const untilClosed = this.connection.untilClosed;

		await untilAborted(this.hold.untilReleased(), untilClosed);

		if (untilClosed.aborted) throw new BrokerClosedError();
	}
}
