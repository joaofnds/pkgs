import { infoMemory } from "./info-memory";

export class SpyMemoryInfo {
	reads = 0;
	private reply: () => Promise<string> = async () =>
		infoMemory({ used: 100, max: 1_000 });

	answer(info: string): void {
		this.reply = async () => info;
	}

	refuse(cause: Error): void {
		this.reply = () => Promise.reject(cause);
	}

	hold(): PromiseWithResolvers<string> {
		const held = Promise.withResolvers<string>();

		this.reply = () => held.promise;

		return held;
	}

	readonly read = (): Promise<string> => {
		this.reads += 1;

		return this.reply();
	};
}
