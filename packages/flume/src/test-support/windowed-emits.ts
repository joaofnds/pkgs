import { Dispatcher } from "../application/dispatcher";
import {
	PUBLISH_WINDOW_MAX_BYTES,
	PUBLISH_WINDOW_MAX_COUNT,
} from "../application/publish-window";
import { EventId, Topic } from "../index";
import { envelopeBytes } from "./envelope-bytes";

const FRAME_OVERHEAD_BYTES = envelopeBytes(
	new EventId({ producer: "test", value: "e-0000" }),
	new Uint8Array(),
).byteLength;

export class WindowedEmits {
	static readonly EVEN_FRAME_BYTES =
		PUBLISH_WINDOW_MAX_BYTES / PUBLISH_WINDOW_MAX_COUNT;
	static readonly EMPTY_FRAME_BYTES = FRAME_OVERHEAD_BYTES;

	constructor(
		private readonly dispatcher: Dispatcher,
		private readonly topic: Topic,
	) {}

	frame({
		index,
		frameBytes,
	}: {
		readonly index: number;
		readonly frameBytes: number;
	}): Promise<void> {
		return this.emit(
			`e-${String(index).padStart(4, "0")}`,
			frameBytes - FRAME_OVERHEAD_BYTES,
		);
	}

	evenFramesLeavingOne(): Promise<void>[] {
		return Array.from({ length: PUBLISH_WINDOW_MAX_COUNT - 1 }, (_, index) =>
			this.frame({ index, frameBytes: WindowedEmits.EVEN_FRAME_BYTES }),
		);
	}

	payloads({
		count,
		payloadBytes,
	}: {
		readonly count: number;
		readonly payloadBytes: number;
	}): Promise<void>[] {
		return Array.from({ length: count }, (_, index) =>
			this.emit(`e-${index}`, payloadBytes),
		);
	}

	private emit(id: string, payloadBytes: number): Promise<void> {
		const emitted = this.dispatcher.dispatchEncoded(
			this.topic,
			new Uint8Array(payloadBytes),
			{ id },
		);

		emitted.catch(() => {});

		return emitted;
	}
}
