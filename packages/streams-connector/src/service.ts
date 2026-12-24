import { Throughput } from "@joaofnds/throughput";
import {
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { ClientClosedError } from "redis";
import { RedisConnection } from "./connection";
import { DeadLetters } from "./dead-letters";
import { StreamsConnectorOptions } from "./options";
import { Message } from "./types";

@Injectable()
export class StreamsService
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly PAYLOAD_KEY = "payload";
	private readonly OLDEST_ID = "0-0";
	private readonly logger = new Logger(StreamsService.name);
	private readonly throughput = new Throughput(60, 1000);
	private reclaimIntervalID?: ReturnType<typeof setInterval>;

	constructor(
		private readonly connection: RedisConnection,
		private readonly options: StreamsConnectorOptions,
		private readonly deadLetters: DeadLetters,
	) {}

	async onApplicationBootstrap() {
		for (const stream of this.options.streams) {
			await this.createGroupIfNotExists(stream);
		}
		this.throughput.start();
		this.writeEmittedEvents();

		this.listen().catch((error) => {
			if (error instanceof ClientClosedError) return;

			this.logger.error(error);
		});

		this.reclaimIntervalID = setInterval(() => {
			this.reclaim().catch((error) => {
				if (error instanceof ClientClosedError) return;

				this.logger.error(error);
			});
		}, this.options.reclaim.interval);
	}

	onApplicationShutdown() {
		clearInterval(this.reclaimIntervalID);
		this.throughput.stop();
	}

	private async listen() {
		while (true) {
			const response = await this.connection.readClient.xReadGroup(
				this.options.stream.group,
				this.options.stream.consumer,
				this.options.streams.map((key) => ({ key, id: ">" })),
				{ BLOCK: this.options.stream.readTimeout, COUNT: 1 },
			);

			if (!response) continue;

			for (const msg of response) {
				this.throughput.hit();
				const { stream, messageID, message } = this.parseXReadGroupMessage(msg);
				this.process(stream, messageID, message);
			}
		}
	}

	private shouldReclaim(): boolean {
		return (
			this.throughput.perSecond() < this.options.reclaim.throughputThreshold
		);
	}

	private async reclaim() {
		if (!this.shouldReclaim()) return;

		for (const stream of this.options.streams) {
			await this.reclaimStream(stream);
		}
	}

	private async reclaimStream(stream: string) {
		let start = this.OLDEST_ID;
		let count = this.options.reclaim.count;

		do {
			const claim = await this.connection.reclaimClient.xAutoClaim(
				stream,
				this.options.stream.group,
				this.options.stream.consumer,
				this.options.reclaim.minIdleTime,
				start,
				{ COUNT: count },
			);
			const refused = await this.retry(stream, claim.messages);

			start = claim.nextId;
			count = refused;
		} while (count > 0 && start !== this.OLDEST_ID);
	}

	private async retry(stream: string, entries: (Message | null)[]) {
		let refused = 0;

		for (const entry of entries) {
			if (entry === null) continue;

			if (await this.isDead(stream, entry.id)) {
				const isStored = await this.giveUpOn(stream, entry);
				if (!isStored) refused++;
			} else {
				const { messageID, message } = this.parseMessage(entry);
				this.process(stream, messageID, message);
			}
		}

		return refused;
	}

	private async isDead(stream: string, messageID: string) {
		const [pending] = await this.connection.reclaimClient.xPendingRange(
			stream,
			this.options.stream.group,
			messageID,
			messageID,
			1,
		);

		return pending.deliveriesCounter >= this.options.reclaim.maxDeliveries;
	}

	private async giveUpOn(stream: string, entry: Message) {
		const [isStored] = await Promise.all([
			this.storeDeadLetter(stream, entry),
			this.announceDeadLetter(stream, entry),
		]);

		return isStored;
	}

	private async storeDeadLetter(stream: string, entry: Message) {
		try {
			await this.deadLetters.store(stream, entry);

			return true;
		} catch (error) {
			this.logger.error(
				`failed to move ${entry.id} of ${stream} to ${this.deadLetters.streamFor(stream)}, so it stays pending`,
				error,
			);

			return false;
		}
	}

	private async announceDeadLetter(stream: string, entry: Message) {
		const event = this.deadLetters.streamFor(stream);

		try {
			await this.options.eventEmitter.emitAsync(event, {
				stream,
				...this.parseMessage(entry),
			});
		} catch (error) {
			this.logger.error(`a listener of ${event} failed`, error);
		}
	}

	private writeEmittedEvents() {
		for (const event of this.options.sendEvents) {
			this.options.eventEmitter.on(event.name, (eventData) =>
				this.connection.writeClient.xAdd(
					event.name,
					"*",
					{ [this.PAYLOAD_KEY]: event.serialize(eventData) },
					{
						TRIM: {
							strategy: "MAXLEN",
							strategyModifier: "~",
							threshold: this.options.stream.maxLen,
						},
					},
				),
			);
		}
	}

	private async process(stream: string, messageID: string, message: string) {
		try {
			const event = this.options.eventFor(stream)?.deserialize(message);
			await this.options.eventEmitter.emitAsync(stream, event);
			await this.connection.writeClient.xAck(
				stream,
				this.options.stream.group,
				messageID,
			);
		} catch (error) {
			this.logger.error("failed to process message", error);
		}
	}

	private async createGroupIfNotExists(stream: string) {
		try {
			await this.connection.writeClient.xGroupCreate(
				stream,
				this.options.stream.group,
				"$",
				{ MKSTREAM: true },
			);
			this.logger.log(
				`consumer group '${this.options.stream.group}' created on stream '${stream}'`,
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("BUSYGROUP")) {
				return;
			}

			throw error;
		}
	}

	private parseXReadGroupMessage(message: {
		name: string;
		messages: Message[];
	}) {
		return {
			stream: message.name,
			...this.parseMessage(message.messages[0]),
		};
	}

	private parseMessage(message: Message) {
		return {
			messageID: message.id,
			message: message.message[this.PAYLOAD_KEY],
		};
	}
}
