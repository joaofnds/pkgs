import {
	NodeSizeSetting,
	UnsupportedNodeSizeError,
} from "./unsupported-node-size-error";

export const NODE_SIZE_SETTINGS: readonly NodeSizeSetting[] = [
	"stream-node-max-entries",
	"stream-node-max-bytes",
];

const MAX_ENTRIES = 10_000;

/** Refuses a node size under which one exact trim, which removes the rest of a node, is unbounded. */
export function requireBoundedNodeSize(
	settings: Readonly<Record<string, string>>,
): void {
	const entries = settings["stream-node-max-entries"];
	const bytes = settings["stream-node-max-bytes"];

	if (!isWithin(entries, MAX_ENTRIES))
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
