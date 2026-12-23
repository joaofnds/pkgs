import { Flume } from "@joaofnds/flume";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";

export class SlotFleet {
	private readonly runs: Collector<string>;
	private readonly released: Gate;

	constructor(private readonly fixture: ContractFixture) {
		this.runs = fixture.collector();
		this.released = fixture.holds.gate();
	}

	get running(): number {
		return this.runs.items.length;
	}

	runningOn(name: string): number {
		return this.runs.items.filter((run) => run === name).length;
	}

	async start(name: string, slots?: number): Promise<Flume> {
		const app = this.fixture.instance();
		const handler = this.fixture.handler(async () => {
			this.runs.add(name);
			await this.released.passed;
		});

		app.topic(this.fixture.topic);
		app.on({ topic: this.fixture.topic, subscription: "charge" }, handler, {
			slots,
		});
		await app.start();

		return app;
	}

	async startEach(names: readonly string[]): Promise<Flume[]> {
		const apps: Flume[] = [];

		for (const name of names) apps.push(await this.start(name));

		return apps;
	}
}
