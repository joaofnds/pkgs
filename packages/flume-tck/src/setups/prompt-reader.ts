import { Flume, Retention } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 60 * 60 * 1000;

/** What a broker that never removes an acknowledged message fails on first, before any claim about the case's own topic. */
export const CONTROL_REMOVED =
	"a control topic removes the event its only subscription acknowledged";

export class PromptReader {
	readonly app: Flume;
	private readonly probe = new FakeProbe();
	private readonly control: string;

	constructor(
		private readonly fixture: ContractFixture,
		retention: Retention,
	) {
		this.app = fixture.instance({ probe: this.probe });
		this.control = `${fixture.topic}.control`;

		this.app.topic(fixture.topic, { retention });
		this.app.topic(this.control, {
			retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
		});
		this.app.on(
			{ topic: fixture.topic, subscription: "prompt" },
			fixture.handler(),
		);
		this.app.on(
			{ topic: this.control, subscription: "prompt" },
			fixture.handler(),
		);
	}

	async emitAcknowledged(): Promise<void> {
		await this.app.emit(this.fixture.topic, 1);
		await this.fixture.poll(
			"the prompt subscription acknowledges the event",
			() =>
				this.probe.handledCalls.some(
					({ sub }) =>
						sub.topic === this.fixture.topic && sub.name === "prompt",
				),
		);
	}

	/** Returns once the control topic has removed an event acknowledged after every earlier one, so any removal those acknowledgements cause has run. */
	async passRemovals(): Promise<void> {
		await this.app.emit(this.control, 1);
		await this.fixture.poll(
			CONTROL_REMOVED,
			async () =>
				(await this.fixture.resources.topicLength(this.control)) === 0,
		);
	}
}
