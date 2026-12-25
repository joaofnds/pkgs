import { Injected } from "./injected";

export class InjectedHold {
	private readonly released = new Injected<Promise<void>>();

	inject(): () => void {
		const released = Promise.withResolvers<void>();
		const undo = this.released.inject(released.promise);

		return () => {
			undo();
			released.resolve();
		};
	}

	async untilReleased(): Promise<void> {
		await this.released.maybeValue();
	}
}
