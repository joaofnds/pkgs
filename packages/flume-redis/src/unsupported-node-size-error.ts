import { CHUNK_ENTRIES } from "./sweep-chunk";

export type NodeSizeSetting =
	"stream-node-max-entries" | "stream-node-max-bytes";

export interface UnsupportedNodeSize {
	readonly setting: NodeSizeSetting;
	readonly value?: string;
}

const BOUNDS: Record<NodeSizeSetting, string> = {
	"stream-node-max-entries": `from 1 to ${CHUNK_ENTRIES}`,
	"stream-node-max-bytes": "above 0",
};

export class UnsupportedNodeSizeError extends Error {
	readonly setting: NodeSizeSetting;
	readonly value?: string;

	constructor({ setting, value }: UnsupportedNodeSize) {
		super(
			`the server's ${setting} is ${value ?? "unreported"}, and flume needs it ${BOUNDS[setting]} so that each trim of its retention sweep removes a bounded number of entries`,
		);
		this.name = "UnsupportedNodeSizeError";
		this.setting = setting;
		this.value = value;
	}
}
