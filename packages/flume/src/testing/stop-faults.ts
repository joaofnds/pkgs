import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { FakeConnection } from "./fake-connection";
import { pendingUntil } from "./pending-until";

/** What a test makes of each consumer stop: held until the broker closes, failed, or reporting a read whose end the broker refused. */
export class StopFaults {
	private holding = false;
	private stopError: unknown;
	private readEndRefusal: unknown;

	constructor(private readonly connection: FakeConnection) {}

	hold(): void {
		this.holding = true;
	}

	failWith(error: unknown): void {
		this.stopError = error;
	}

	refuseReadEndsWith(cause: unknown): void {
		this.readEndRefusal = cause;
	}

	reportReadEnd(lifetime: ConsumerLifetime): void {
		if (this.readEndRefusal !== undefined)
			lifetime.readFailed(this.readEndRefusal);
	}

	async answered(): Promise<void> {
		const { untilClosed } = this.connection;

		if (this.holding) await pendingUntil(untilClosed);

		if (untilClosed.aborted) throw new BrokerClosedError();
	}

	throwIfFailed(): void {
		if (this.stopError !== undefined) throw this.stopError;
	}
}
