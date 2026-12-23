import { SystemRandom } from "@joaofnds/flume";
import { createClient } from "redis";

interface Barrier {
	readonly token: string;
	readonly reached: () => void;
}

export class MonitorRecording {
	private readonly monitor: ReturnType<typeof createClient>;
	private readonly random = new SystemRandom();
	private lines: string[] = [];
	private barrier?: Barrier;

	constructor(private readonly inspector: ReturnType<typeof createClient>) {
		this.monitor = inspector.duplicate();
	}

	async start(): Promise<void> {
		await this.monitor.connect();
		await this.monitor.monitor((line) => this.record(line));
	}

	async take(): Promise<string[]> {
		const token = `barrier-${this.random.id()}`;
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
