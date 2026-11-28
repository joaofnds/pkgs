import { beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	AckPolicy,
	ConsumerConfig,
	DeliverPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	RetentionPolicy,
	StreamConfig,
} from "@nats-io/jetstream";
import {
	deliverPolicyFor,
	ensureConsumer,
	ensureStream,
	JetStreamAdmin,
} from "./jetstream-topology";
import { consumerAddressFor, streamFor } from "./nats-address";

const GENERATION = "topology";
const STREAM = streamFor(GENERATION);

function subscription(
	topic: string,
	startFrom: "new" | "beginning" = "new",
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name: "workers",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
		startFrom,
	});
}

const EXISTING_CREATED = "2026-11-14T03:00:00.000000000Z";
const ADDED_CREATED = "2026-11-14T03:05:00.000000000Z";

type StreamAddConfig = Partial<StreamConfig> & { name: string };

class FakeJetStreamAdmin implements JetStreamAdmin {
	readonly addedStreams: StreamAddConfig[] = [];
	readonly addedConsumers: Partial<ConsumerConfig>[] = [];

	private streamInfoError?: unknown;
	private consumerInfoError?: unknown;
	private consumerConfig?: Partial<ConsumerConfig>;

	readonly streams = {
		info: async (): Promise<{ created: string }> => {
			if (this.streamInfoError) throw this.streamInfoError;
			return { created: EXISTING_CREATED };
		},
		add: async (cfg: StreamAddConfig): Promise<{ created: string }> => {
			this.addedStreams.push(cfg);
			return { created: ADDED_CREATED };
		},
	};

	readonly consumers = {
		info: async (): Promise<{ config: Partial<ConsumerConfig> }> => {
			if (this.consumerInfoError) throw this.consumerInfoError;
			if (!this.consumerConfig) {
				throw new JetStreamApiError({
					code: 404,
					description: "consumer not found",
					err_code: JetStreamApiCodes.ConsumerNotFound,
				});
			}
			return { config: this.consumerConfig };
		},
		add: async (
			_stream: string,
			cfg: Partial<ConsumerConfig>,
		): Promise<{ config: Partial<ConsumerConfig> }> => {
			this.addedConsumers.push(cfg);
			this.consumerConfig = cfg;
			return { config: cfg };
		},
	};

	failStreamInfo(error: unknown): void {
		this.streamInfoError = error;
	}

	failConsumerInfo(error: unknown): void {
		this.consumerInfoError = error;
	}
}

describe(ensureStream, () => {
	let admin: FakeJetStreamAdmin;

	beforeEach(() => {
		admin = new FakeJetStreamAdmin();
	}, 30_000);

	it("creates the stream when the lookup reports it missing", async () => {
		admin.failStreamInfo(
			new JetStreamApiError({
				code: 404,
				description: "stream not found",
				err_code: JetStreamApiCodes.StreamNotFound,
			}),
		);

		const created = await ensureStream(admin, STREAM);

		expect(created).toBe(ADDED_CREATED);
		expect(admin.addedStreams).toEqual([
			{
				name: STREAM.name,
				subjects: [`${STREAM.subjectPrefix}.>`],
				retention: RetentionPolicy.Limits,
			},
		]);
	});

	it("resolves with an existing stream's creation time and adds none", async () => {
		const created = await ensureStream(admin, STREAM);

		expect(created).toBe(EXISTING_CREATED);
		expect(admin.addedStreams).toEqual([]);
	});

	describe("when the lookup fails for any other reason", () => {
		it("rethrows and creates no stream", async () => {
			const failure = new Error("boom");
			admin.failStreamInfo(failure);

			await expect(ensureStream(admin, STREAM)).rejects.toBe(failure);

			expect(admin.addedStreams).toEqual([]);
		});
	});
});

describe(ensureConsumer, () => {
	const address = consumerAddressFor(
		subscription("orders"),
		GENERATION,
		"unused",
	);
	const options = {
		ackWaitMs: 5000,
		maxAttempts: 3,
		startPolicy: DeliverPolicy.New,
	};
	let admin: FakeJetStreamAdmin;

	beforeEach(() => {
		admin = new FakeJetStreamAdmin();
	}, 30_000);

	it("creates the consumer at the given deliver policy when the lookup reports it missing", async () => {
		await ensureConsumer(admin, address, {
			...options,
			createPolicy: DeliverPolicy.All,
		});

		expect(admin.addedConsumers).toEqual([
			{
				durable_name: address.durable,
				filter_subject: address.subject,
				ack_policy: AckPolicy.Explicit,
				deliver_policy: DeliverPolicy.All,
				ack_wait: 5_000_000_000,
				max_deliver: -1,
				metadata: {
					"flume.startPolicy": DeliverPolicy.New,
					"flume.maxAttempts": "3",
				},
			},
		]);
	});

	it("binds an existing recovered consumer that retains the requested start policy", async () => {
		await ensureConsumer(admin, address, {
			...options,
			createPolicy: DeliverPolicy.All,
		});

		await ensureConsumer(admin, address, options);

		expect(admin.addedConsumers).toHaveLength(1);
	});

	describe("when the lookup fails for any other reason", () => {
		it("rethrows and creates no consumer", async () => {
			const failure = new Error("boom");
			admin.failConsumerInfo(failure);

			await expect(ensureConsumer(admin, address, options)).rejects.toBe(
				failure,
			);

			expect(admin.addedConsumers).toEqual([]);
		});
	});
});

describe(deliverPolicyFor, () => {
	it("starts a subscription from the beginning at the first message", () => {
		expect(deliverPolicyFor(subscription("orders", "beginning"))).toBe(
			DeliverPolicy.All,
		);
	});

	it("starts a new subscription at the next message", () => {
		expect(deliverPolicyFor(subscription("orders", "new"))).toBe(
			DeliverPolicy.New,
		);
	});
});
