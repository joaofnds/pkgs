import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { connectedBroker } from "../test-support/connected-broker";
import { jsonEnvelope } from "../test-support/json-envelope";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { Worker } from "./worker";

describe(Worker, () => {
	let broker;
	let workers;

	beforeEach(async () => {
		const clock = new FakeClock();

		broker = await connectedBroker(new FakeServer(), { clock });
		workers = RunningWorkers.over(broker, { clock, probe: new FakeProbe() });
	});

	afterEach(() => workers.stop());

	it("acknowledges a delivery whose handler resolves with any value", async () => {
		const sub = sendEmail({
			handler: { handle: () => Promise.resolve("cut") },
		});
		await workers.running(sub);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: jsonEnvelope({}),
		});

		expect(settlementOf(msg)).toEqual({
			acked: true,
			nacked: false,
			parked: false,
		});
	});
});
