import { RequestsInFlight } from "./requests-in-flight";

/** Counts an instance's emits and acknowledgements while they wait on the broker's answer. */
export class UnansweredRequests implements RequestsInFlight {
	private readonly waiting = { emits: 0, acknowledgements: 0 };

	get emits(): number {
		return this.waiting.emits;
	}

	get acknowledgements(): number {
		return this.waiting.acknowledgements;
	}

	emit(send: () => Promise<void>): Promise<void> {
		return this.wait("emits", send);
	}

	acknowledge(send: () => Promise<void>): Promise<void> {
		return this.wait("acknowledgements", send);
	}

	private async wait(
		kind: keyof RequestsInFlight,
		send: () => Promise<void>,
	): Promise<void> {
		this.waiting[kind] += 1;
		try {
			await send();
		} finally {
			this.waiting[kind] -= 1;
		}
	}
}
