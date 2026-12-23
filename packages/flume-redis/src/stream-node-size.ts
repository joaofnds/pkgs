import { CHUNK_ENTRIES } from "./sweep-chunk";
import {
	NodeSizeSetting,
	UnsupportedNodeSizeError,
} from "./unsupported-node-size-error";

export const NODE_SIZE_SETTINGS: readonly NodeSizeSetting[] = [
	"stream-node-max-entries",
	"stream-node-max-bytes",
];

/** One exact trim removes the rest of a node, so an unbounded node size leaves it unbounded. */
export function requireBoundedNodeSize(
	settings: Readonly<Record<string, string>>,
): void {
	const entries = settings["stream-node-max-entries"];
	const bytes = settings["stream-node-max-bytes"];

	if (!isWithin(entries, CHUNK_ENTRIES))
		throw new UnsupportedNodeSizeError({
			setting: "stream-node-max-entries",
			value: entries,
		});

	if (!isWithin(bytes, Number.MAX_SAFE_INTEGER))
		throw new UnsupportedNodeSizeError({
			setting: "stream-node-max-bytes",
			value: bytes,
		});
}

function isWithin(value: string | undefined, max: number): boolean {
	const size = Number(value);
	return Number.isSafeInteger(size) && size >= 1 && size <= max;
}
