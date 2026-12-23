import { TopologyEntry } from "../index";

export function decodedEntry(entry: TopologyEntry): unknown {
	return JSON.parse(new TextDecoder().decode(entry.encode()));
}
