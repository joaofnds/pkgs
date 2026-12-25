import { EventId } from "../domain/event-id";
import { Deadline } from "../mechanism/deadline";
import { PublishRefusedError } from "../ports/publish-refused-error";

export const PUBLISH_WINDOW_MAX_COUNT = 1_024;
export const PUBLISH_WINDOW_MAX_BYTES = 2 * 1024 * 1024;

export interface PublishReservation {
	release(): void;
}

interface WaitingPublish {
	readonly bytes: number;
	admit(): void;
}

export class PublishWindow {
	private count = 0;
	private bytes = 0;
	private readonly waiting = new Set<WaitingPublish>();

	admit(
		bytes: number,
		eventId: EventId,
		deadline: Deadline,
	): Promise<PublishReservation> {
		if (this.waiting.size === 0 && this.fits(bytes)) {
			return Promise.resolve(this.charge(bytes));
		}

		return new Promise((resolve, reject) => {
			const publish: WaitingPublish = {
				bytes,
				admit: () => {
					cancelTimer();
					resolve(this.charge(bytes));
				},
			};

			this.waiting.add(publish);

			const cancelTimer = deadline.onExpiry(() => {
				this.waiting.delete(publish);
				reject(new PublishRefusedError("window-full", eventId));

				this.admitWaiting();
			});
		});
	}

	private fits(bytes: number): boolean {
		return (
			this.count < PUBLISH_WINDOW_MAX_COUNT &&
			bytes <= PUBLISH_WINDOW_MAX_BYTES - this.bytes
		);
	}

	private charge(bytes: number): PublishReservation {
		this.count++;
		this.bytes += bytes;

		return {
			release: () => {
				this.count--;
				this.bytes -= bytes;

				this.admitWaiting();
			},
		};
	}

	private admitWaiting(): void {
		for (const publish of this.waiting) {
			if (!this.fits(publish.bytes)) return;

			this.waiting.delete(publish);
			publish.admit();
		}
	}
}
