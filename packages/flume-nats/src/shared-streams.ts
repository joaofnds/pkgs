import { BrokerSetting } from "@joaofnds/flume/adapter";
import { StorageType, StreamConfig, StreamInfo } from "@nats-io/jetstream";

import { AnsweredRequests } from "./answered-requests";
import { JetStreamSession } from "./jetstream-session";

const SHARED_FIELDS = ["storage", "num_replicas"] as const;

type SharedSettings = Pick<StreamConfig, (typeof SHARED_FIELDS)[number]>;

export class SharedStreams {
	readonly created: SharedSettings;

	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		replicas: number,
	) {
		this.created = { storage: StorageType.File, num_replicas: replicas };
	}

	async reconcile(stream: string): Promise<void> {
		const session = this.session();
		const info = await this.requests.maybeMissing(() =>
			session.manager.streams.info(stream),
		);
		if (info === undefined) return;

		if (this.fieldsToChange(info.config).length === 0) return;

		await this.requests.maybeMissing(() =>
			session.manager.streams.update(stream, this.wanted(info.config)),
		);
	}

	drift(
		stream: "record" | "parking" | "redrive",
		{ config }: StreamInfo,
	): readonly BrokerSetting[] {
		const wanted = this.wanted(config);
		return this.fieldsToChange(config).map((field) => ({
			field: `${stream}.${field}`,
			declared: wanted[field],
			actual: config[field],
		}));
	}

	private fieldsToChange(
		config: StreamConfig,
	): readonly (typeof SHARED_FIELDS)[number][] {
		const wanted = this.wanted(config);
		return SHARED_FIELDS.filter((field) => wanted[field] !== config[field]);
	}

	private wanted({ num_replicas }: StreamConfig): SharedSettings {
		return {
			...this.created,
			num_replicas: Math.max(this.created.num_replicas, num_replicas),
		};
	}
}
