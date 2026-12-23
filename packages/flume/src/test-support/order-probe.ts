import { Consumer } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";

export interface ProbeCall {
	readonly call: "published" | "handled" | "failed" | "ackFailed" | "parked";
	readonly acked: boolean;
	readonly nacked: boolean;
	readonly parked?: true;
}

export class OrderProbe implements Probe {
	readonly calls: ProbeCall[] = [];
	private current?: FakeDeliveredMessage;

	observe(consumer: Consumer): Consumer {
		return {
			prepare: (sub, lease, deliver, signal) =>
				consumer.prepare(
					sub,
					lease,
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

	published(): void {
		this.calls.push({ call: "published", acked: false, nacked: false });
	}

	publishFailed(): void {}

	subscriptionEnded(): void {}

	topologyDrift(): void {}

	topologyRereadFailed(): void {}

	readFailed(): void {}

	sweepFailed(): void {}

	gap(): void {}

	parkedExpired(): void {}

	dropped(): void {}

	handled(): void {
		this.record("handled");
	}

	failed(): void {
		this.record("failed");
	}

	ackFailed(): void {
		this.record("ackFailed");
	}

	handBackFailed(): void {}

	leaseExtensionFailed(): void {}

	parked(): void {
		this.record("parked");
	}

	parkFailed(): void {}

	private record(call: ProbeCall["call"]): void {
		if (!this.current)
			throw new Error("expected a broker delivery before its probe event");

		const { acked, nacked, parked } = this.current;

		this.calls.push({
			call,
			acked,
			nacked,
			...(parked !== undefined && { parked: true }),
		});
	}
}
