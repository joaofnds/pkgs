import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { RecordEntry } from "../record-entry";

function ownership(entry: RecordEntry, from: number, to: number) {
	if (entry.kind === "absent") return entry;

	return {
		owner: entry.owner,
		state: entry.state,
		declaredDuringStart: entry.declaredAt >= from && entry.declaredAt <= to,
	};
}

export const declarationCases = {
	"writes each entry of a first declaration with its owner and the server time":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", fixture.handler());
			const from = await fixture.serverTime();

			await app.start();

			const to = await fixture.serverTime();
			const entries = await fixture.entries("charge");
			assertClaim({
				claim:
					"each entry names its owner and a first-declared time read during the start",
				actual: entries.map((entry) => ownership(entry, from, to)),
				expected: [
					{ owner: "tck", state: "active", declaredDuringStart: true },
					{ owner: "tck", state: "active", declaredDuringStart: true },
				],
			});
		},

	"writes the entries of a topic and position that have none": async (
		fixture: ContractFixture,
	) => {
		await fixture.createResources("charge");
		const app = fixture.instance();
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", fixture.handler());

		await app.start();

		const entries = await fixture.entries("charge");
		assertClaim({
			claim: "the start writes an entry for each resource it adopts",
			actual: entries.map((entry) => entry.kind),
			expected: ["present", "present"],
		});
	},

	"reports each broker setting a topic created elsewhere holds as drift":
		async (fixture: ContractFixture) => {
			const differing = await fixture.createDriftedTopic();
			const app = fixture.instance();
			app.topic(fixture.topic);

			await app.start();

			assertClaim({
				claim: "the start reports each differing broker setting as drift",
				actual: app.status().drift,
				expected: differing.map((setting) => ({
					topic: fixture.topic,
					...setting,
				})),
			});
		},
};
