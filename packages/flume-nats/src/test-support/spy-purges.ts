import { PurgeOpts } from "@nats-io/jetstream";
import { PurgingManager } from "../bounded-purges";

export class SpyPurges implements PurgingManager {
	readonly requested: (PurgeOpts | undefined)[] = [];

	readonly streams = {
		purge: async (_stream: string, options?: PurgeOpts) => {
			this.requested.push(options);

			return { success: true, purged: 0 };
		},
	};
}
