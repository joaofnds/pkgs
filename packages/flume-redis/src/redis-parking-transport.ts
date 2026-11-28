import {
	Envelope,
	InvalidFlumeConfigurationError,
	isReplayId,
	MAX_PARKING_FRAME_BYTES,
	PublishOutcomeError,
	PublishWindow,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import {
	type ParkingEntry,
	type ParkingTransport,
	parkingPageSize,
	type ReplayAttempt,
	type ReplayNativeSend,
} from "@joaofnds/flume/operator";
import { RESP_TYPES } from "redis";
import { RedisConnection } from "./redis-connection";
import { publishRedisFrame } from "./redis-publish";
import { RedisRegistration, streamId } from "./redis-registration";

export class RedisParkingTransport implements ParkingTransport {
	constructor(
		private readonly registration: RedisRegistration,
		private readonly connection: () => RedisConnection,
		private readonly window: PublishWindow,
	) {}

	private member(parking: Topic) {
		if (!parking.parking)
			throw new InvalidFlumeConfigurationError(
				"redis.replay.destination",
				"a declared member parking address",
			);
		return this.registration.manifest.member(new Topic(parking.name), {
			...parking.parking,
			name: parking.parking.subscription,
		});
	}

	private async range(
		parking: Topic,
		start: string,
		end: string,
		limit: number,
	): Promise<ParkingEntry[]> {
		this.member(parking);
		const connection = this.connection();
		const check = connection.pinWriters();
		const rows = await connection.control.run((writer) =>
			writer
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.sendCommand<[Buffer, Buffer[]][]>([
					"XRANGE",
					this.registration.addresses.stream(parking),
					start,
					end,
					"COUNT",
					String(limit),
				]),
		);
		check();
		return rows.map(([id, fields]) => ({
			position: streamId(String(id)),
			...((fields.length === 2 ||
				(fields.length === 4 &&
					String(fields[2]) === "flume-park-source" &&
					/^(live|replay):[0-9]+-[0-9]+$/.test(String(fields[3])))) &&
				fields[0].equals(Buffer.from("payload")) &&
				fields[1].length <= MAX_PARKING_FRAME_BYTES && { frame: fields[1] }),
		}));
	}

	async page(parking: Topic, after?: string, limit?: number) {
		const size = parkingPageSize(limit);
		const entries = await this.range(
			parking,
			after === undefined ? "-" : `(${streamId(after)}`,
			"+",
			size,
		);
		return {
			entries,
			...(entries.length === size && {
				next: entries[entries.length - 1].position,
			}),
		};
	}
	async read(
		parking: Topic,
		position: string,
	): Promise<ParkingEntry | undefined> {
		const id = streamId(position);
		return (await this.range(parking, id, id, 1))[0];
	}
	async send(parking: Topic, attempt: ReplayAttempt) {
		const member = this.member(parking);
		const connection = this.connection();
		const check = connection.pinWriters();
		await Promise.all(
			[connection.control, connection.publisher].map((lane) => {
				// A one-credit publisher can still attest its own native endpoint.
				let previous: Promise<unknown> = Promise.resolve();
				return this.registration.verifyMember(
					{
						sendCommand: (args) => {
							previous = previous.then(() => {
								check();
								return lane.run((writer) => writer.sendCommand(args));
							});
							return previous;
						},
					},
					member,
				);
			}),
		);
		return this.submit(
			connection,
			member.topic,
			parking,
			this.registration.addresses.replay(parking),
			attempt,
			check,
			attempt.id,
		);
	}
	async sendLive(topic: Topic, attempt: ReplayAttempt) {
		if (topic.parking)
			throw new InvalidFlumeConfigurationError(
				"redis.outbox.destination",
				"a declared live topic",
			);
		this.registration.manifest.partition(topic);
		const connection = this.connection();
		return this.submit(
			connection,
			topic,
			topic,
			this.registration.addresses.stream(topic),
			attempt,
			connection.pinWriters(),
		);
	}
	private submit(
		connection: RedisConnection,
		live: Topic,
		destination: Topic,
		stream: string,
		attempt: ReplayAttempt,
		check: () => void,
		replayId?: string,
	) {
		if (
			attempt.destination !== destination.key() ||
			!isReplayId(attempt.id) ||
			Envelope.parse(attempt.body).id.key() !== attempt.eventId
		)
			throw new PublishOutcomeError(
				"refused",
				new Error("Mismatched Redis relay intent"),
			);
		validateTopicFrame(live, attempt.body);
		return attempt.submit((): ReplayNativeSend => {
			const retired = Promise.withResolvers<void>();
			try {
				check();
				const outcome = publishRedisFrame(
					connection.publisher,
					this.window,
					stream,
					attempt.body,
					{
						replayId,
						deadline:
							performance.now() + Math.max(0, attempt.deadline - Date.now()),
						check,
						retired: retired.resolve,
					},
				).then(
					() => "confirmed" as const,
					(cause: unknown) =>
						cause instanceof PublishOutcomeError
							? cause.outcome
							: ("unknown" as const),
				);
				return { outcome, retired: retired.promise };
			} catch (cause) {
				retired.resolve();
				throw new PublishOutcomeError("refused", cause);
			}
		});
	}
}
