import { Throughput } from "@joaofnds/throughput";
import {
	BeforeApplicationShutdown,
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
} from "@nestjs/common";

import { RedisConnection } from "./connection";
import { DeadLetters } from "./dead-letters";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import type { Timers } from "./timers";
import { Message } from "./types";
import { waitAtMost } from "./wait-at-most";

@Injectable()
export class StreamsService
	implements OnApplicationBootstrap, BeforeApplicationShutdown
{
	private readonly PAYLOAD_KEY = "payload";
	private readonly OLDEST_ID = "0-0";
	private readonly LATEST_ID = "$";
	private readonly READ_RETRY_DELAY_MS = 1000;
	private readonly HANDLER_TIMEOUT_MS = 5000;
	private readonly logger = new Logger(StreamsService.name);
	private readonly stopping = new AbortController();
	private readonly work = new Set<Promise<void>>();
	private readonly throughput: Throughput;

	constructor(
		private readonly connection: RedisConnection,
		private readonly options: StreamsConnectorOptions,
		private readonly deadLetters: DeadLetters,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		this.throughput = new Throughput(60, 1000, timers.ticker(), () =>
			timers.now(),
		);
	}

	async onApplicationBootstrap() {
		await this.createGroups(this.LATEST_ID);
		this.throughput.start();
		this.writeEmittedEvents();
		if (this.options.streams.length > 0) this.track(this.receiveEvents());
	}

	async beforeApplicationShutdown() {
		this.stopping.abort();
		this.throughput.stop();

		await waitAtMost(
			this.options.stream.readTimeout + this.HANDLER_TIMEOUT_MS,
			this.finishWork(),
			this.timers,
		);
	}

	private async finishWork() {
		while (this.work.size > 0) await Promise.all(this.work);
	}

	private track(work: Promise<void>) {
		this.work.add(work);
		work.then(() => this.work.delete(work));
	}

	private async receiveEvents() {
		await Promise.all([
			this.listen(),
			...this.options.streams.map((stream) => this.reclaimPeriodically(stream)),
		]);
	}

	private async listen() {
		while (!this.stopping.signal.aborted) {
			try {
				await this.createGroups(this.OLDEST_ID);
				await this.readEvents();
			} catch (error) {
				if (this.stopping.signal.aborted) return;

				this.logger.error("failed to read events", error);
				await this.timers.pauseBeforeRetry(
					this.READ_RETRY_DELAY_MS,
					this.stopping.signal,
				);
			}
		}
	}

	private async readEvents() {
		while (!this.stopping.signal.aborted) {
			const response = await this.connection.readClient.xReadGroup(
				this.options.stream.group,
				this.options.stream.consumer,
				this.options.streams.map((key) => ({ key, id: ">" })),
				{ BLOCK: this.options.stream.readTimeout, COUNT: 1 },
			);

			if (!response) continue;

			for (const { name, messages } of response) {
				this.throughput.hit();
				this.handle(name, messages[0]);
			}
		}
	}

	private shouldReclaim(): boolean {
		return (
			this.throughput.perSecond() < this.options.reclaim.throughputThreshold
		);
	}

	private async reclaimPeriodically(stream: string) {
		while (true) {
			await this.timers.pause(
				this.options.reclaim.interval,
				this.stopping.signal,
			);
			if (this.stopping.signal.aborted) return;

			if (this.shouldReclaim()) await this.reclaim(stream);
		}
	}

	private async reclaim(stream: string) {
		try {
			await this.retryIdleEvents(stream);
		} catch (error) {
			if (this.stopping.signal.aborted) return;

			this.logger.error(`failed to reclaim events of ${stream}`, error);
		}
	}

	private async retryIdleEvents(stream: string) {
		let remaining = this.options.reclaim.count;
		let isRefused = false;

		for await (const { id, deliveriesCounter } of this.idleEvents(stream)) {
			const isLastDelivery =
				deliveriesCounter + 1 >= this.options.reclaim.maxDeliveries;
			if (isLastDelivery && isRefused) continue;

			const entry = await this.maybeClaim(stream, id);
			if (!entry) continue;

			if (isLastDelivery) {
				const isStored = await this.moveToDeadLetters(stream, entry);
				isRefused = !isStored;
				if (isRefused) continue;
			} else {
				this.handle(stream, entry);
			}

			remaining--;
			if (remaining === 0) return;
		}
	}

	private async *idleEvents(stream: string) {
		let start = "-";
		while (!this.stopping.signal.aborted) {
			const [event] = await this.connection.reclaimClient.xPendingRange(
				stream,
				this.options.stream.group,
				start,
				"+",
				1,
				{ IDLE: this.options.reclaim.minIdleTime },
			);
			if (!event || this.stopping.signal.aborted) return;

			yield event;

			start = `(${event.id}`;
		}
	}

	private async maybeClaim(stream: string, messageID: string) {
		const [entry] = await this.connection.reclaimClient.xClaim(
			stream,
			this.options.stream.group,
			this.options.stream.consumer,
			this.options.reclaim.minIdleTime,
			messageID,
		);
		return entry;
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

		this.track(this.announceDeadLetter(stream, entry));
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

	private handle(stream: string, entry: Message) {
		this.track(this.process(stream, entry));
	}

	private async process(stream: string, entry: Message) {
		const { messageID, message } = this.parseMessage(entry);
		try {
			const event = this.options.eventFor(stream).deserialize(message);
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

	private parseMessage(message: Message) {
		return {
			messageID: message.id,
			message: message.message[this.PAYLOAD_KEY],
		};
	}
}
