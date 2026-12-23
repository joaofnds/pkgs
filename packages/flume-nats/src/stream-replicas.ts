import { BrokerSetting } from "@joaofnds/flume";
import { StreamInfo } from "@nats-io/jetstream";
import { AnsweredRequests } from "./answered-requests";
import { JetStreamSession } from "./jetstream-session";

/** The replica count of the streams several services share, which each service may declare differently. */
export class StreamReplicas {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		readonly declared: number,
	) {}

	/** Never lowers a stream's count, since a service that declares more shares the stream. */
	async raise(stream: string): Promise<void> {
		const { streams } = this.session().manager;
		const info = await this.requests.unlessMissing(() => streams.info(stream));
		if (info === undefined || info.config.num_replicas >= this.declared) return;

		await this.requests.send(() =>
			streams.update(stream, { ...info.config, num_replicas: this.declared }),
		);
	}

	/** The replicas the stream is short of, as a setting that drifted. A stream with more is no drift. */
	missing(
		stream: "record" | "parking" | "redrive",
		{ config }: StreamInfo,
	): readonly BrokerSetting[] {
		if (config.num_replicas >= this.declared) return [];

		return [
			{
				field: `${stream}.num_replicas`,
				declared: this.declared,
				actual: config.num_replicas,
			},
		];
	}
}
