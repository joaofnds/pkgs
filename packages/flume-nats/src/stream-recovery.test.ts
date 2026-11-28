import { beforeEach, describe, expect, it } from "bun:test";
import { waitFor } from "@joaofnds/flume-tck";
import {
	ConsumerConfig,
	ConsumerNotification,
	JetStreamApiCodes,
	JetStreamApiError,
	StreamConfig,
} from "@nats-io/jetstream";
import { JetStreamAdmin } from "./jetstream-topology";
import { streamFor } from "./nats-address";
import { StreamRecovery } from "./stream-recovery";
import { Feed } from "./test-support/feed";

const STREAM = streamFor("recover", "parking");
const ORIGINAL = "2026-11-14T03:00:00.000000000Z";
const RECREATED = "2026-11-14T03:05:00.000000000Z";

const STREAM_NOT_FOUND = new JetStreamApiError({
	code: 404,
	description: "stream not found",
	err_code: JetStreamApiCodes.StreamNotFound,
});

// every fake call settles in microtasks, so one macrotask lets a recovery that
// has started run to its end
const settle = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

class FakeStreamAdmin implements JetStreamAdmin {
	readonly addedStreams: string[] = [];
	infoCalls = 0;
	private created?: string = ORIGINAL;
	private infoError?: unknown;
	private addGate?: Promise<void>;

	readonly streams = {
		info: async (stream: string): Promise<{ created: string }> => {
			if (stream !== STREAM.name)
				throw new Error(`unexpected stream ${stream}`);
			this.infoCalls += 1;
			if (this.infoError) throw this.infoError;
			if (this.created === undefined) throw STREAM_NOT_FOUND;
			return { created: this.created };
		},
		add: async (
			cfg: Partial<StreamConfig> & { name: string },
		): Promise<{ created: string }> => {
			this.addedStreams.push(cfg.name);
			await this.addGate;
			this.created = RECREATED;
			return { created: RECREATED };
		},
	};

	readonly consumers = {
		info: async () => ({ config: {} }),
		add: async (
			_stream: string,
			_cfg: Partial<ConsumerConfig>,
		): Promise<unknown> => ({}),
	};

	deleteStream(): void {
		this.created = undefined;
	}

	recreateStreamElsewhere(): void {
		this.created = RECREATED;
	}

	failInfo(error: unknown): void {
		this.infoError = error;
	}

	answerInfo(): void {
		this.infoError = undefined;
	}

	holdAdds(): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.addGate = promise;
		return resolve;
	}
}

describe(StreamRecovery, () => {
	let admin: FakeStreamAdmin;
	let notifications: Feed<ConsumerNotification>;
	let recreatedDurables: number;
	let recreateFailure: unknown;

	const consumerDeleted: ConsumerNotification = {
		type: "consumer_deleted",
		code: 409,
		description: "Consumer Deleted",
	};
	const streamNotFound: ConsumerNotification = {
		type: "stream_not_found",
		name: STREAM.name,
	};

	beforeEach(() => {
		admin = new FakeStreamAdmin();
		notifications = new Feed();
		recreatedDurables = 0;
		recreateFailure = undefined;
		void new StreamRecovery(
			admin,
			STREAM,
			async () => {
				if (recreateFailure) throw recreateFailure;
				recreatedDurables += 1;
			},
			ORIGINAL,
		).watch(notifications);
	}, 30_000);

	describe("when the stream is deleted", () => {
		beforeEach(() => {
			admin.deleteStream();
		}, 30_000);

		it("recreates the stream and then the durable", async () => {
			notifications.push(consumerDeleted);

			await waitFor(() => recreatedDurables === 1);
			expect(admin.addedStreams).toEqual([STREAM.name]);
		});

		it("recreates them once for notifications that arrive during the recreate", async () => {
			const release = admin.holdAdds();
			notifications.push(consumerDeleted);
			await waitFor(() => admin.addedStreams.length === 1);
			notifications.push(streamNotFound);
			await settle();

			release();

			await waitFor(() => recreatedDurables === 1);
			await settle();
			expect(admin.addedStreams).toEqual([STREAM.name]);
		});

		it("recreates nothing again for a later notification about the same loss", async () => {
			notifications.push(consumerDeleted);
			await waitFor(() => recreatedDurables === 1);

			notifications.push(streamNotFound);
			await waitFor(() => admin.infoCalls === 2);
			await settle();

			expect(recreatedDurables).toBe(1);
			expect(admin.addedStreams).toEqual([STREAM.name]);
		});

		it("retries on the next notification after a failed attempt", async () => {
			recreateFailure = new Error("connection closed");
			notifications.push(consumerDeleted);
			await waitFor(() => admin.addedStreams.length === 1);
			await settle();

			recreateFailure = undefined;
			notifications.push(streamNotFound);

			await waitFor(() => recreatedDurables === 1);
		});

		it("retries on the next notification after a failed stream lookup", async () => {
			admin.failInfo(new Error("timeout"));
			notifications.push(consumerDeleted);
			await waitFor(() => admin.infoCalls === 1);
			await settle();

			admin.answerInfo();
			notifications.push(consumerDeleted);

			await waitFor(() => recreatedDurables === 1);
		});
	});

	it("recreates only the durable when another client already recreated the stream", async () => {
		admin.recreateStreamElsewhere();

		notifications.push({
			type: "consumer_not_found",
			name: "orders__workers",
			stream: STREAM.name,
			count: 1,
		});

		await waitFor(() => recreatedDurables === 1);
		expect(admin.addedStreams).toEqual([]);
	});

	it("leaves the durable deleted while its stream survives", async () => {
		notifications.push(consumerDeleted);
		await waitFor(() => admin.infoCalls === 1);
		await settle();

		expect(recreatedDurables).toBe(0);
		expect(admin.addedStreams).toEqual([]);
	});

	it("looks the stream up for no other notification", async () => {
		notifications.push({ type: "heartbeats_missed", count: 2 });
		notifications.push({
			type: "heartbeat",
			lastConsumerSequence: 0,
			lastStreamSequence: 0,
		});
		await settle();
		notifications.push(consumerDeleted);
		await waitFor(() => admin.infoCalls > 0);
		await settle();

		expect(admin.infoCalls).toBe(1);
	});
});
