import { setTimeout } from "node:timers/promises";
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
	private readonly LATEST_ID = "$";
	private readonly READ_RETRY_DELAY_MS = 1000;
	private readonly logger = new Logger(StreamsService.name);
	private readonly throughput = new Throughput(60, 1000);
	private readonly reclaiming = new Set<string>();
	private reclaimIntervalID?: ReturnType<typeof setInterval>;
	private isStopping = false;

	constructor(
		private readonly connection: RedisConnection,
		private readonly options: StreamsConnectorOptions,
		private readonly deadLetters: DeadLetters,
	) {}

	async onApplicationBootstrap() {
		await this.createGroups(this.LATEST_ID);
		this.throughput.start();
		this.writeEmittedEvents();
		if (this.options.streams.length > 0) this.listen();
		this.reclaimIntervalID = setInterval(
			() => this.reclaim(),
			this.options.reclaim.interval,
		);
	}

	onApplicationShutdown() {
		this.isStopping = true;
		clearInterval(this.reclaimIntervalID);
		this.throughput.stop();
	}

	private async listen() {
		while (true) {
			try {
				await this.createGroups(this.OLDEST_ID);
				await this.readEvents();
			} catch (error) {
				if (this.isStopping) return;
				if (error instanceof ClientClosedError) throw error;

				this.logger.error("failed to read events", error);
				await setTimeout(this.READ_RETRY_DELAY_MS);
			}
		}
	}

	private async readEvents() {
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

	private reclaim() {
		if (!this.shouldReclaim()) return;

		for (const stream of this.options.streams) this.reclaimStream(stream);
	}

	private async reclaimStream(stream: string) {
		if (this.reclaiming.has(stream)) return;

		this.reclaiming.add(stream);
		try {
			await this.retryIdleEvents(stream);
		} catch (error) {
			if (this.isStopping) return;

			this.logger.error(`failed to reclaim events of ${stream}`, error);
		} finally {
			this.reclaiming.delete(stream);
		}
	}

	private async retryIdleEvents(stream: string) {
		let start = this.OLDEST_ID;
		let remaining = this.options.reclaim.count;
		let isRefused = false;

		do {
			const claim = await this.connection.reclaimClient.xAutoClaim(
				stream,
				this.options.stream.group,
				this.options.stream.consumer,
				this.options.reclaim.minIdleTime,
				start,
				{ COUNT: remaining },
			);
			start = claim.nextId;

			for (const entry of claim.messages) {
				if (entry === null) continue;

				const deliveries = await this.pendingDeliveries(stream, entry.id);
				const isFinished = deliveries === 0;
				if (isFinished) continue;

				if (deliveries < this.options.reclaim.maxDeliveries) {
					const { messageID, message } = this.parseMessage(entry);
					this.process(stream, messageID, message);
					remaining--;
				} else if (!isRefused) {
					const isMoved = await this.moveToDeadLetters(stream, entry);
					if (isMoved) remaining--;
					else isRefused = true;
				}
			}
		} while (remaining > 0 && start !== this.OLDEST_ID);
	}

	private async pendingDeliveries(stream: string, messageID: string) {
		const [pending] = await this.connection.reclaimClient.xPendingRange(
			stream,
			this.options.stream.group,
			messageID,
			messageID,
			1,
		);

		return pending?.deliveriesCounter ?? 0;
	}

	private async moveToDeadLetters(stream: string, entry: Message) {
		try {
			await this.deadLetters.store(stream, entry);
		} catch (error) {
			this.logger.error(
				`failed to move ${entry.id} of ${stream} to ${this.deadLetters.streamFor(stream)}`,
				error,
			);

			return false;
		}

		this.announceDeadLetter(stream, entry);
		await this.acknowledge(stream, entry.id);

		return true;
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
			this.options.eventEmitter.on(event.name, (eventData) => {
				const sent = this.connection.writeClient.xAdd(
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
				);
				sent.catch((error) =>
					this.logger.error(`failed to send ${event.name}`, error),
				);

				return sent;
			});
		}
	}

	private async process(stream: string, messageID: string, message: string) {
		try {
			const event = this.options.eventFor(stream)?.deserialize(message);
			await this.options.eventEmitter.emitAsync(stream, event);
			await this.acknowledge(stream, messageID);
		} catch (error) {
			this.logger.error("failed to process message", error);
		}
	}

	private async acknowledge(stream: string, messageID: string) {
		await this.connection.writeClient.xAck(
			stream,
			this.options.stream.group,
			messageID,
		);
	}

	private async createGroups(startID: string) {
		for (const stream of this.options.streams) {
			await this.createGroupIfNotExists({ stream, startID });
		}
	}

	private async createGroupIfNotExists({
		stream,
		startID,
	}: {
		stream: string;
		startID: string;
	}) {
		try {
			await this.connection.writeClient.xGroupCreate(
				stream,
				this.options.stream.group,
				startID,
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
