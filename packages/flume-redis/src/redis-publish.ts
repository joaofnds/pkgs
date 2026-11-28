import {
	Bytes,
	PublishOutcomeError,
	type PublishReservation,
	PublishWindow,
} from "@joaofnds/flume";
import { ErrorReply } from "redis";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import { PAYLOAD_FIELD } from "./stream-message";

export function publishRedisFrame(
	lane: RedisCommandLane,
	window: PublishWindow,
	stream: string,
	body: Bytes,
	options: {
		staged?: PublishReservation;
		deadline?: number;
		check?: () => void;
		replayId?: string;
		retired?: () => void;
	} = {},
): Promise<void> {
	// Bound both the SDK's payload and a native wire copy until retirement.
	const wireBytes =
		body.byteLength +
		Buffer.byteLength(stream) +
		(options.replayId?.length ?? 0) +
		128;
	const transport = window.transport(2 * wireBytes, options.staged);
	return lane
		.execute(
			Math.min(transport.deadline, options.deadline ?? Infinity),
			(writer) => {
				try {
					options.check?.();
				} catch (cause) {
					throw new RedisCommandRefused("Redis publication authority expired", {
						cause,
					});
				}
				const payload = Buffer.allocUnsafeSlow(body.byteLength);
				payload.set(body);
				return writer.xAddNoMkStream(stream, "*", {
					[PAYLOAD_FIELD]: payload,
					...(options.replayId && { replayId: options.replayId }),
				});
			},
			() => {
				transport.release();
				options.retired?.();
			},
		)
		.then(
			(id) => {
				if (id === null)
					throw new PublishOutcomeError(
						"rejected",
						new Error("Redis destination stream is missing"),
					);
			},
			(cause) => {
				if (cause instanceof PublishOutcomeError) throw cause;
				throw new PublishOutcomeError(
					cause instanceof RedisCommandRefused
						? "refused"
						: cause instanceof ErrorReply
							? "rejected"
							: "unknown",
					cause,
				);
			},
		);
}
