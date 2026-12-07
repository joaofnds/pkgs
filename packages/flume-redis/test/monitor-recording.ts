import { createClient } from "redis";

interface Barrier {
	readonly token: string;
	readonly reached: () => void;
}

/** Records the lines `MONITOR` prints for every command the server runs, from `start` to `stop`, on a duplicate of the inspector's connection. */
export class MonitorRecording {
	private readonly monitor: ReturnType<typeof createClient>;
	private lines: string[] = [];
	private barrier?: Barrier;

	constructor(private readonly inspector: ReturnType<typeof createClient>) {
		this.monitor = inspector.duplicate();
	}

	async start(): Promise<void> {
		await this.monitor.connect();
		await this.monitor.monitor((line) => this.record(line));
	}

	/** The lines printed since the last take, through every command sent before this call. */
	async take(): Promise<string[]> {
		const token = `barrier-${crypto.randomUUID()}`;
		const reached = Promise.withResolvers<void>();
		this.barrier = { token, reached: reached.resolve };

		await this.inspector.echo(token);
		await reached.promise;

		const taken = this.lines;
		this.lines = [];

		return taken;
	}

	stop(): void {
		this.monitor.destroy();
	}

	private record(line: string): void {
		if (this.barrier !== undefined && line.includes(this.barrier.token)) {
			this.barrier.reached();
			this.barrier = undefined;
			return;
		}

		this.lines.push(line);
	}
}
