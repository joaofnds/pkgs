import {
	BroadcastGrant,
	DeliveryMode,
	ManifestSubscription,
	TopologyManifest,
	validateAddressPart,
} from "@joaofnds/flume";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisAdminClient, RedisAdminSession } from "./redis-admin-session";
import {
	drift,
	RedisRegistration,
	RedisTopologyClient,
	RedisTopologyReceipt,
} from "./redis-registration";
import { runtimeAccess } from "./redis-runtime-acl";

function canonical(grant: BroadcastGrant): string {
	return JSON.stringify([
		grant.authority,
		grant.generation,
		grant.member,
		grant.issuanceId,
		grant.principal,
	]);
}

function declared(registration: RedisRegistration, input: BroadcastGrant) {
	const { authority, generation, member, issuanceId, principal } = input;
	validateAddressPart(issuanceId, "redis.broadcastGrant.issuanceId");
	validateAddressPart(principal, "redis.broadcastGrant.principal");
	const found = registration.manifest.topics
		.flatMap((part) => part.subscriptions)
		.find(
			(row) =>
				row.delivery === DeliveryMode.Broadcast && row.parking.key() === member,
		);
	if (
		!found ||
		registration.receipt.authority !== authority ||
		registration.manifest.generation !== generation
	)
		throw drift("broadcast grant declaration");
	return {
		member: found,
		grant: Object.freeze({
			authority,
			generation,
			member,
			issuanceId,
			principal,
		}),
	};
}

export class RedisBroadcastAuthority {
	private readonly registration: RedisRegistration;
	private readonly session: RedisAdminSession;
	constructor(
		private readonly client: RedisAdminClient,
		manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.registration = RedisRegistration.bind(
			manifest,
			receipt,
			resolveReclaim(reclaim),
		);
		this.session = new RedisAdminSession(client);
	}

	/** The deployment operator fences the previous principal on all eligible ingresses before replacement. */
	install(
		input: BroadcastGrant,
		expectedPreviousIssuanceId: string | null,
	): Promise<void> {
		return this.checkIssuance(input, { expectedPreviousIssuanceId });
	}
	/** Check a completed native issuance, including a claim already spent by its holder. */
	verify(input: BroadcastGrant): Promise<void> {
		return this.checkIssuance(input);
	}
	private async checkIssuance(
		input: BroadcastGrant,
		install?: { expectedPreviousIssuanceId: string | null },
	): Promise<void> {
		const { member, grant } = declared(this.registration, input);
		const { addresses } = this.registration;
		const group = this.registration.group(member),
			expected = canonical(grant);
		const active = addresses.activeGrantKey(group),
			issued = addresses.issuedKey(grant.issuanceId),
			principal = addresses.principalKey(grant.principal),
			claim = addresses.claimKey(grant.issuanceId);
		await this.session.watched(
			[addresses.seal, active, issued, principal, claim],
			async () => {
				await this.registration.verifyMember(this.client, member);
				await runtimeAccess(
					this.client,
					grant.principal,
					this.registration,
					claim,
					[addresses.stream(member.parking)],
				);
				const who = await this.client.sendCommand([
					"ACL",
					"DRYRUN",
					grant.principal,
					"ACL",
					"WHOAMI",
				]);
				if (String(who) !== "OK")
					throw drift("broadcast principal cannot verify identity");
				const records = await Promise.all(
					[active, issued, principal, claim].map((key) =>
						this.client.sendCommand(["GET", key]),
					),
				);
				const [old, currentIssuance, byPrincipal, consumed] = records.map(
					(value) => (value === null ? null : String(value)),
				);
				if (
					old === grant.issuanceId &&
					currentIssuance === expected &&
					byPrincipal === grant.issuanceId
				)
					return;
				if (
					!install ||
					old !== install.expectedPreviousIssuanceId ||
					currentIssuance !== null ||
					byPrincipal !== null ||
					consumed !== null
				)
					throw drift("broadcast predecessor or reused grant");
				if (old !== null) {
					const previous = await this.client.sendCommand([
						"GET",
						addresses.issuedKey(old),
					]);
					if (previous === null)
						throw drift("missing predecessor issuance receipt");
					const row: unknown = JSON.parse(String(previous));
					if (
						!Array.isArray(row) ||
						row.length !== 5 ||
						row[0] !== grant.authority ||
						row[1] !== grant.generation ||
						row[2] !== grant.member ||
						row[3] !== old ||
						typeof row[4] !== "string"
					)
						throw drift("broadcast predecessor receipt");
					if (
						(await this.client.sendCommand(["ACL", "GETUSER", row[4]])) !== null
					)
						throw drift("broadcast predecessor principal must be revoked");
				}
				const [confirmed] = await this.session.execute([
					[
						"MSET",
						active,
						grant.issuanceId,
						issued,
						expected,
						principal,
						grant.issuanceId,
					],
				]);
				if (String(confirmed) !== "OK")
					throw drift("unconfirmed broadcast issuance");
			},
		);
	}
}

export class RedisBroadcastAdmissions {
	private readonly grants = new Map<string, BroadcastGrant>();
	constructor(
		private readonly registration: RedisRegistration,
		grants: readonly BroadcastGrant[] = [],
	) {
		if (!Array.isArray(grants) || grants.length > 256)
			throw drift("broadcast grant list");
		for (const input of grants) {
			const { grant } = declared(registration, input);
			if (this.grants.has(grant.member))
				throw drift("duplicate broadcast grant");
			this.grants.set(grant.member, grant);
		}
	}
	async claim(
		client: RedisTopologyClient,
		member: ManifestSubscription,
	): Promise<(reader: RedisTopologyClient) => Promise<void>> {
		const grant = this.grants.get(member.parking.key());
		if (!grant) throw drift("broadcast issuance required");
		const { addresses } = this.registration;
		const active = addresses.activeGrantKey(this.registration.group(member)),
			issued = addresses.issuedKey(grant.issuanceId),
			claim = addresses.claimKey(grant.issuanceId);
		const verifyIssued = async (c: RedisTopologyClient) => {
			if (String(await c.sendCommand(["ACL", "WHOAMI"])) !== grant.principal)
				throw drift("broadcast principal");
			if (
				String(await c.sendCommand(["GET", active])) !== grant.issuanceId ||
				String(await c.sendCommand(["GET", issued])) !== canonical(grant)
			)
				throw drift("broadcast issuance");
		};
		await verifyIssued(client);
		const nonce = crypto.randomUUID();
		if (Number(await client.sendCommand(["SETNX", claim, nonce])) !== 1)
			throw drift("consumed broadcast issuance");
		return async (reader) => {
			await verifyIssued(reader);
			if (String(await reader.sendCommand(["GET", claim])) !== nonce)
				throw drift("broadcast claim");
		};
	}
}
