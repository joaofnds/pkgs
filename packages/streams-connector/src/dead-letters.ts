import { Injectable } from "@nestjs/common";
import { RedisConnection } from "./connection";
import { StreamsConnectorOptions } from "./options";
import { Message } from "./types";

@Injectable()
export class DeadLetters {
	constructor(
		private readonly connection: RedisConnection,
		private readonly options: StreamsConnectorOptions,
	) {}

	streamFor(stream: string): string {
		return `dead:${stream}`;
	}

	async store(stream: string, entry: Message) {
		await this.keep(this.streamFor(stream), entry);

		await this.connection.reclaimClient.xAck(
			stream,
			this.options.stream.group,
			entry.id,
		);
	}

	private async keep(deadStream: string, entry: Message) {
		try {
			await this.add(deadStream, entry.id, entry);
		} catch (error) {
			if (!this.isIdTaken(error)) throw error;
			if (await this.isKept(deadStream, entry.id)) return;

			await this.add(deadStream, await this.nextId(deadStream), entry);
		}
	}

	private async add(deadStream: string, id: string, entry: Message) {
		await this.connection.reclaimClient.xAdd(
			deadStream,
			id,
			{ ...entry.message, messageID: entry.id },
			{
				TRIM: {
					strategy: "MAXLEN",
					strategyModifier: "~",
					threshold: this.options.stream.deadMaxLen,
				},
			},
		);
	}

	private isIdTaken(error: unknown) {
		return error instanceof Error && error.message.includes("equal or smaller");
	}

	private async isKept(deadStream: string, messageID: string) {
		const entries = await this.connection.reclaimClient.xRange(
			deadStream,
			messageID,
			messageID,
		);

		return entries?.some(
			({ id, message }) => (message.messageID ?? id) === messageID,
		);
	}

	private async nextId(deadStream: string) {
		const info = await this.connection.reclaimClient.xInfoStream(deadStream);
		const [milliseconds, sequence] = info["last-generated-id"].split("-");

		return `${milliseconds}-${BigInt(sequence) + 1n}`;
	}
}
