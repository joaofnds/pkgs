import { SystemRandom, Topic } from "@joaofnds/flume";
import { createFlumeInstance, FakeClock } from "@joaofnds/flume/testing";
import { AcknowledgedTrim } from "../../src/acknowledged-trim";
import { RedisConnection } from "../../src/redis-connection";

const random = new SystemRandom();

export interface TrimSetup {
	readonly control: RedisConnection;
	readonly topic: Topic;
	readonly stream: string;
	readonly withoutGroups?: "everything" | "nothing";
}

export interface OpenedTrim {
	readonly trim: AcknowledgedTrim;
	readonly clock: FakeClock;
	readonly failures: readonly unknown[];
}

export class OpenedTrims implements AsyncDisposable {
	private readonly trims: AcknowledgedTrim[] = [];

	open({ withoutGroups = "everything", ...setup }: TrimSetup): OpenedTrim {
		const clock = new FakeClock();
		const failures: unknown[] = [];
		const trim = new AcknowledgedTrim({
			...setup,
			withoutGroups,
			instance: createFlumeInstance({ clock, random }),
			failed: (cause) => failures.push(cause),
		});

		this.trims.push(trim);

		return { trim, clock, failures };
	}

	async run(setup: TrimSetup): Promise<OpenedTrim> {
		const opened = this.open(setup);

		opened.trim.acknowledged();
		await opened.trim.stop();

		return opened;
	}

	async stop(): Promise<void> {
		await Promise.all(this.trims.splice(0).map((trim) => trim.stop()));
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}
}
