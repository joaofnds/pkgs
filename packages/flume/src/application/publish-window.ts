import { EventId } from "../domain/event-id";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { Deadline } from "./deadline";

export const PUBLISH_WINDOW_MAX_COUNT = 64;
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
	private readonly waiting: WaitingPublish[] = [];

	admit(
		bytes: number,
		eventId: EventId,
		deadline: Deadline,
	): Promise<PublishReservation> {
		if (this.waiting.length === 0 && this.fits(bytes))
			return Promise.resolve(this.charge(bytes));

		return new Promise((resolve, reject) => {
			const publish: WaitingPublish = {
				bytes,
				admit: () => {
					cancelTimer();
					resolve(this.charge(bytes));
				},
			};

			this.waiting.push(publish);
			const cancelTimer = deadline.onExpiry(() => {
				this.waiting.splice(this.waiting.indexOf(publish), 1);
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
		while (this.waiting.length > 0 && this.fits(this.waiting[0].bytes)) {
			const [next] = this.waiting.splice(0, 1);
			next.admit();
		}
	}
}
