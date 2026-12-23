import { MAX_LIVE_FRAME_BYTES } from "@joaofnds/flume/testing";

export function overTheFrameLimit(): Uint8Array {
	return new Uint8Array(MAX_LIVE_FRAME_BYTES + 1).fill(1);
}
