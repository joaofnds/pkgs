import { ConsumerNotification } from "@nats-io/jetstream";
import { ensureStream, JetStreamAdmin } from "./jetstream-topology";
import { StreamAddress } from "./nats-address";

const DURABLE_LOST: Record<ConsumerNotification["type"], boolean> = {
	consumer_deleted: true,
	consumer_not_found: true,
	stream_not_found: true,
	heartbeats_missed: false,
	no_responders: false,
	exceeded_limits: false,
	debug: false,
	discard: false,
	next: false,
	heartbeat: false,
	flow_control: false,
	consumer_pinned: false,
	consumer_unpinned: false,
	reset: false,
	ordered_consumer_recreated: false,
};

export class StreamRecovery {
	private recovering = false;

	constructor(
		private readonly admin: JetStreamAdmin,
		private readonly stream: StreamAddress,
		private readonly recreateDurable: () => Promise<void>,
		private streamCreated: string,
	) {}

	async watch(source: AsyncIterable<ConsumerNotification>): Promise<void> {
		try {
			for await (const notification of source) {
				if (DURABLE_LOST[notification.type]) this.recover();
			}
		} catch {
			// the client ends its status listeners without an error, and the
			// caller starts this loop un-awaited, so a throw would go unhandled
		}
	}

	private recover(): void {
		if (this.recovering) return;

		this.recovering = true;
		void this.restore()
			.catch(() => {
				// the consumer keeps reporting its stall, and its next notification
				// retries
			})
			.finally(() => {
				this.recovering = false;
			});
	}

	private async restore(): Promise<void> {
		const created = await ensureStream(this.admin, this.stream);
		// the same stream means only the durable was deleted, and its stream
		// still holds a backlog that no recreated position would keep
		if (created === this.streamCreated) return;

		await this.recreateDurable();
		this.streamCreated = created;
	}
}
