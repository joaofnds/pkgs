import { TopologyEntry } from "../adapter";

export function decodedEntry(entry: TopologyEntry): unknown {
	return JSON.parse(new TextDecoder().decode(entry.encode()));
}
