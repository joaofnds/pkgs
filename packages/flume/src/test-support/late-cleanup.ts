import { type PreparedConsumer } from "../adapter";
import { preparedHandle } from "./prepared-handle";

export class LateCleanup {
	readonly closing = Promise.withResolvers<void>();
	private readonly cleanup = Promise.withResolvers<void>();

	handle(): PreparedConsumer {
		return preparedHandle({
			stop: async () => {
				this.closing.resolve();
				await this.cleanup.promise;
			},
		});
	}

	finish(): void {
		this.cleanup.resolve();
	}
}
