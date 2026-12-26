import {
	EntryReplacement,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../src/topology-store-decorator";

export class RefusedReplacements extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly refusal: unknown,
	) {
		super(inner);
	}

	override replaceEntry(
		_address: TopologyEntryAddress,
		_replacement: EntryReplacement,
	): Promise<boolean> {
		return Promise.reject(this.refusal);
	}
}
