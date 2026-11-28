import { validateAddressPart } from "../domain/address-part";
import { BroadcastGrant } from "../domain/broadcast-grant";
import { DeliveryMode } from "../domain/delivery-mode";
import {
	ManifestSubscription,
	TopologyManifest,
} from "../domain/topology-manifest";
import { DeploymentJournal } from "./deployment-journal";
import { EndpointFence, snapshotFence } from "./endpoint-fence";

export interface BroadcastClaimStore<T extends BroadcastGrant> {
	install(
		member: ManifestSubscription,
		grant: BroadcastGrant,
		previous: T | null,
	): Promise<T>;
	verify(member: ManifestSubscription, registered: T): Promise<void>;
}

export interface BroadcastGrantChange<T extends BroadcastGrant> {
	readonly previous: T | null;
	readonly next: BroadcastGrant;
}

/** The deployment owner controls credentials and connections at every eligible ingress.
 * Initial issuance also requires exclusive control of the registered member. */
export interface BroadcastCredentialFence<T extends BroadcastGrant> {
	inventory(change: BroadcastGrantChange<T>): Promise<EndpointFence>;
	retire(
		change: BroadcastGrantChange<T>,
		inventory: EndpointFence,
	): Promise<void>;
	verify(
		change: BroadcastGrantChange<T>,
		inventory: EndpointFence,
	): Promise<EndpointFence>;
}

interface Issuance<T extends BroadcastGrant> extends BroadcastGrantChange<T> {
	readonly inventory: EndpointFence;
}

const issuance = "broadcast.issue";

export class BroadcastGrantOperator<T extends BroadcastGrant> {
	constructor(
		private readonly journal: DeploymentJournal,
		private readonly manifest: TopologyManifest,
		private readonly store: BroadcastClaimStore<T>,
		private readonly credentials: BroadcastCredentialFence<T>,
	) {}

	private declaredMember(member: ManifestSubscription): ManifestSubscription {
		const declared = this.manifest.member(member.topic, member);
		if (
			member.delivery !== DeliveryMode.Broadcast ||
			declared.manifestRevision !== member.manifestRevision
		)
			throw new Error("expected a broadcast member of the registered manifest");
		return declared;
	}

	async issue(
		requested: ManifestSubscription,
		principal: string,
		expectedRevision: number,
	): Promise<T> {
		validateAddressPart(principal, "broadcast.principal");
		const member = this.declaredMember(requested);
		const target = JSON.stringify([
			this.manifest.generation,
			member.parking.key(),
		]);
		const capture = async (issuanceId: string) => {
			const saved = this.journal.receipt(issuance, target);
			const previous: T | null = saved ? JSON.parse(saved).registered : null;
			if (previous?.principal === principal)
				throw new Error("replacement requires a fresh runtime principal");

			const next: BroadcastGrant = {
				authority: this.journal.status().authority,
				generation: this.manifest.generation,
				member: member.parking.key(),
				principal,
				issuanceId,
			};
			const inventory = snapshotFence(
				await this.credentials.inventory({ previous, next }),
			);
			return JSON.stringify({ previous, next, inventory });
		};
		const submit = async (saved: string) => {
			const change: Issuance<T> = JSON.parse(saved);
			const inventory = snapshotFence(change.inventory);
			await this.credentials.retire(change, inventory);
			const fence = snapshotFence(
				await this.credentials.verify(change, inventory),
			);
			if (
				JSON.stringify(fence.endpoints) !== JSON.stringify(inventory.endpoints)
			)
				throw new Error(
					"broadcast credential fence omitted an eligible endpoint",
				);

			const registered = await this.store.install(
				member,
				change.next,
				change.previous,
			);
			for (const key of [
				"authority",
				"generation",
				"member",
				"principal",
				"issuanceId",
			] as const) {
				if (registered[key] !== change.next[key])
					throw new Error("registered broadcast claim differs from issuance");
			}
			await this.store.verify(member, registered);
			return JSON.stringify({ registered, inventory, fence });
		};
		const result = await this.journal.execute(
			{
				kind: issuance,
				target,
				contract: JSON.stringify([this.manifest.revision, principal]),
				expectedRevision,
			},
			{ capture, apply: submit, reconcile: submit },
		);
		const { registered }: { registered: T } = JSON.parse(result);
		await this.store.verify(member, registered);
		return registered;
	}
}
