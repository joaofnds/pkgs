import { Consumer } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";

export interface ProbeCall {
	call: "dispatched" | "processed" | "failed" | "ackFailed" | "deadLettered";
	acked: boolean;
	nacked: boolean;
}

export class OrderProbe implements Probe {
	readonly calls: ProbeCall[] = [];
	private current?: FakeDeliveredMessage;

	observe(consumer: Consumer): Consumer {
		return {
			prepare: (sub, deliver, signal) =>
				consumer.prepare(
					sub,
					(msg) => {
						if (!(msg instanceof FakeDeliveredMessage))
							throw new Error("expected a fake broker delivery");

						this.current = msg;
						return deliver(msg);
					},
					signal,
				),
		};
	}

	dispatched(): void {
		this.calls.push({ call: "dispatched", acked: false, nacked: false });
	}

	dispatchFailed(): void {}

	processed(): void {
		this.record("processed");
	}

	failed(): void {
		this.record("failed");
	}

	ackFailed(): void {
		this.record("ackFailed");
	}

	deadLettered(): void {
		this.record("deadLettered");
	}

	private record(call: ProbeCall["call"]): void {
		if (!this.current)
			throw new Error("expected a broker delivery before its probe event");

		const { acked, nacked } = this.current;
		this.calls.push({ call, acked, nacked });
	}
}
