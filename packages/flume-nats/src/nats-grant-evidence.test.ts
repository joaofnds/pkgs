import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	InvalidFlumeConfigurationError,
	TopologyMismatchError,
} from "@joaofnds/flume";
import { natsClaimAddress, registeredGrants } from "./nats-broadcast-grant";
import { readWitnessRecord } from "./nats-grant-evidence";
import { checkPriorIssuances } from "./nats-member-witness";

const created = "2026-11-28T18:45:16.123456789Z";
const digest = (s: string) =>
	createHash("sha256").update(s).digest("base64url");
const reservation = {
	principal: digest("principal"),
	issuance: digest("issuance"),
	identity: digest("identity"),
	claimCreated: null,
};
describe("stored member witness evidence", () => {
	it("requires all three digests and the creation evidence for the requested phase", () => {
		expect(readWitnessRecord(JSON.stringify(reservation), false)).toEqual(
			reservation,
		);
		const commit = { ...reservation, claimCreated: created };
		expect(readWitnessRecord(JSON.stringify(commit), true)).toEqual(commit);
		for (const body of [
			undefined,
			"incomplete",
			"null",
			"[]",
			"{}",
			JSON.stringify({ ...reservation, principal: undefined }),
			JSON.stringify({ ...reservation, issuance: "absent" }),
			JSON.stringify({ ...reservation, identity: 4 }),
			JSON.stringify({ ...reservation, claimCreated: undefined }),
			JSON.stringify(commit),
		])
			expect(() => readWitnessRecord(body, false)).toThrow(
				TopologyMismatchError,
			);
		for (const evidence of [null, 3, "", "yesterday", "2026-02-30T12:00:00Z"])
			expect(() =>
				readWitnessRecord(
					JSON.stringify({ ...reservation, claimCreated: evidence }),
					true,
				),
			).toThrow(TopologyMismatchError);
	});
	it("requires a complete matching reservation and commit at their recorded positions", async () => {
		const grant = {
			authority: "authority",
			generation: "generation",
			member: "member",
			principal: "new",
			issuanceId: "new-issuance",
		};
		const entry = (seq: number, value: unknown) => ({
			seq,
			string: () => JSON.stringify(value),
		});
		const first = entry(1, reservation);
		const commit = { ...reservation, claimCreated: created };
		const second = entry(2, commit);
		const inspect = (records: (typeof first | null)[]) =>
			checkPriorIssuances(async (seq) => records[seq - 1], 2, grant);
		await inspect([first, second]);
		for (const rows of [
			[null, second],
			[entry(1, {}), second],
			[first, null],
			[first, entry(2, {})],
			[first, entry(2, { ...commit, principal: digest("other") })],
			[first, entry(3, commit)],
		])
			await expect(inspect(rows)).rejects.toBeInstanceOf(TopologyMismatchError);
	});
});

describe("registered broadcast grant evidence", () => {
	const grant = {
		authority: "deployment",
		generation: "blue",
		member: "member",
		issuanceId: "issuance",
		principal: "worker",
	};
	const claim = {
		stream: natsClaimAddress(grant).stream.name,
		created,
		operationId: grant.issuanceId,
	};
	const witness = {
		stream: "member-witness",
		created,
		operationId: "enrollment",
		sequence: 1,
	};
	const registered = { ...grant, claim, witness };
	// A serialized credential handoff has no compile-time type.
	function restore(value: unknown) {
		return registeredGrants(JSON.parse(JSON.stringify([value])));
	}
	it("snapshots every required field before giving the grant to a runtime", () => {
		const snapshot = restore(registered).get(grant.member);
		expect(snapshot).toEqual(registered);
		expect(Object.isFrozen(snapshot?.claim)).toBe(true);
		expect(Object.isFrozen(snapshot?.witness)).toBe(true);
	});
	it("rejects a missing, partial or invalid receipt with a typed boundary error", () => {
		for (const data of [
			null,
			[],
			{},
			{ ...registered, authority: undefined },
			{ ...registered, member: undefined },
			{ ...registered, principal: null },
			{ ...registered, issuanceId: "" },
			{ ...grant, claim },
			{ ...grant, witness },
			{ ...registered, claim: null },
			{ ...registered, witness: null },
			{ ...registered, claim: {} },
			{ ...registered, witness: {} },
			{ ...registered, claim: { ...claim, created: "no incarnation" } },
			{ ...registered, claim: { ...claim, operationId: undefined } },
			{ ...registered, witness: { ...witness, stream: undefined } },
			{ ...registered, witness: { ...witness, operationId: null } },
			{ ...registered, witness: { ...witness, created: undefined } },
			...[0, 0.5, 129, "1"].map((sequence) => ({
				...registered,
				witness: { ...witness, sequence },
			})),
		])
			expect(() => restore(data)).toThrow(InvalidFlumeConfigurationError);
	});
});
