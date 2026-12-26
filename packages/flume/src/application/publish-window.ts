import { Deadline } from "../mechanism/deadline";
import { Room } from "../mechanism/room";
import { EmittedEvent } from "../ports/emitted-event";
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
	private readonly room = new Room({
		count: PUBLISH_WINDOW_MAX_COUNT,
		bytes: PUBLISH_WINDOW_MAX_BYTES,
	});
	private readonly waiting = new Set<WaitingPublish>();

	admit(
		bytes: number,
		event: EmittedEvent,
		deadline: Deadline,
	): Promise<PublishReservation> {
		if (this.waiting.size === 0 && this.room.fits(bytes)) {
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
				reject(new PublishRefusedError("window-full", event));

				this.admitWaiting();
			});
		});
	}

	private charge(bytes: number): PublishReservation {
		this.room.take(bytes);

		return {
			release: () => {
				this.room.free(bytes);

				this.admitWaiting();
			},
		};
	}

	private admitWaiting(): void {
		for (const publish of this.waiting) {
			if (!this.room.fits(publish.bytes)) return;

			this.waiting.delete(publish);
			publish.admit();
		}
	}
}
