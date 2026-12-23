import { infoMemory } from "./info-memory";

export class StubMemoryInfo {
	reads = 0;
	reply: string | Error | Promise<string> = infoMemory({
		used: 100,
		max: 1_000,
	});

	readonly read = async (): Promise<string> => {
		this.reads += 1;
		if (this.reply instanceof Error) throw this.reply;

		return await this.reply;
	};
}
