import { SettlementUnconfirmedError } from "@joaofnds/flume";

interface Acknowledgement {
	readonly id: string;
	readonly check: () => void;
	readonly result: PromiseWithResolvers<void>;
}

export class AckBatch {
	private readonly entries: Acknowledgement[] = [];

	get size(): number {
		return this.entries.length;
	}

	add(id: string, check: () => void): Promise<void> {
		const result = Promise.withResolvers<void>();
		this.entries.push({ id, check, result });
		return result.promise;
	}

	async submit(command: (ids: string[]) => Promise<number>): Promise<void> {
		let admitted = this.entries;
		// An expiration check can synchronously run a host abort listener that
		// revokes another entry already checked in this pass.
		while (admitted.length) {
			const current = admitted.filter((entry) => {
				try {
					entry.check();
					return true;
				} catch (cause) {
					entry.result.reject(new SettlementUnconfirmedError(cause));
					return false;
				}
			});
			if (current.length === admitted.length) break;
			admitted = current;
		}
		if (admitted.length === 0) return;

		try {
			const count = await command(admitted.map((entry) => entry.id));
			if (count !== admitted.length)
				throw new Error(
					`Redis acknowledged ${count} of ${admitted.length} entries`,
				);
			for (const entry of admitted) entry.result.resolve();
		} catch (cause) {
			const error = new SettlementUnconfirmedError(cause);
			for (const entry of admitted) entry.result.reject(error);
			throw cause;
		}
	}
}
