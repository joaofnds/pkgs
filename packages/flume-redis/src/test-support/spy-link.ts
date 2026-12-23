import { PooledLink } from "../redis-deduplication-pool";

export class SpyLink implements PooledLink {
	unwatched = 0;

	readonly name: string;
	readonly isOpen: boolean;
	readonly connection = {
		unwatch: async () => {
			this.unwatched += 1;
		},
	};

	constructor(state: { readonly name: string; readonly isOpen: boolean }) {
		this.name = state.name;
		this.isOpen = state.isOpen;
	}
}
