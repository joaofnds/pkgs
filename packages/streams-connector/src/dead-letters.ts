import { Injectable } from "@nestjs/common";

import { RedisConnection } from "./connection";
import { Message } from "./message";
import { StreamsConnectorOptions } from "./options";

@Injectable()
export class DeadLetters {
	private readonly PAGE_SIZE = 100;

	constructor(
		private readonly connection: RedisConnection,
		private readonly options: StreamsConnectorOptions,
	) {}

	streamFor(stream: string): string {
		return `dead:${stream}`;
	}

	async store(stream: string, entry: Message) {
		const deadStream = this.streamFor(stream);
		try {
			await this.add(deadStream, entry.id, entry);
		} catch (error) {
			if (!this.isIdTaken(error)) throw error;

			if (await this.isKept(deadStream, entry.id)) return;

			const nextId = await this.nextId(deadStream);
			await this.add(deadStream, nextId, entry);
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
		let start = messageID;
		while (true) {
			const page = await this.connection.reclaimClient.xRange(
				deadStream,
				start,
				"+",
				{ COUNT: this.PAGE_SIZE },
			);
			if (page?.some((entry) => this.isCopyOf(messageID, entry))) return true;

			const last = page?.at(-1);
			if (!last) return false;

			start = `(${last.id}`;
		}
	}

	private isCopyOf(messageID: string, { id, message }: Message) {
		return (message.messageID ?? id) === messageID;
	}

	private async nextId(deadStream: string) {
		const info = await this.connection.reclaimClient.xInfoStream(deadStream);
		const [milliseconds, sequence] = info["last-generated-id"].split("-");

		return `${milliseconds}-${BigInt(sequence) + 1n}`;
	}
}
