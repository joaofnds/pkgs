import { ManifestSubscription, TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisTopologyReceipt } from "./redis-registration";
import { RedisAdminClient, RedisTopologyAdmin } from "./redis-topology-admin";

export class RedisTopologyOperator {
	private readonly admin: RedisTopologyAdmin;
	private readonly contract: string;

	constructor(
		private readonly journal: DeploymentJournal,
		client: RedisAdminClient,
		private readonly manifest: TopologyManifest,
		reclaim?: Partial<ReclaimOptions>,
	) {
		const { authority } = journal.status();
		const settings = resolveReclaim(reclaim);
		this.admin = new RedisTopologyAdmin(client, manifest, authority, settings);
		this.contract = JSON.stringify([
			authority,
			manifest.revision,
			settings.interval,
			settings.minIdleTime,
			settings.throughputThreshold,
		]);
	}

	async provisionRoutes(): Promise<RedisTopologyReceipt> {
		const submit = async () =>
			JSON.stringify(await this.admin.provisionRoutes());
		const receipt = await this.journal.register(
			{
				kind: "redis.routes",
				target: this.manifest.generation,
				contract: this.contract,
			},
			{
				capture: async () => this.manifest.generation,
				apply: submit,
				reconcile: submit,
				verify: async (saved) => this.admin.verifyRoutes(JSON.parse(saved)),
			},
		);
		return Object.freeze(JSON.parse(receipt));
	}

	async enroll(member: ManifestSubscription): Promise<string> {
		const target = JSON.stringify([
			this.manifest.generation,
			member.parking.key(),
		]);
		const submit = async (frontier: string) => {
			await this.admin.enroll(member, frontier);
			return frontier;
		};
		return this.journal.register(
			{ kind: "redis.enroll", target, contract: this.contract },
			{
				capture: () => this.admin.captureFrontier(member),
				apply: submit,
				reconcile: submit,
				verify: (saved) => this.admin.verifyEnrollment(member, saved),
			},
		);
	}

	async provision(): Promise<RedisTopologyReceipt> {
		const receipt = await this.provisionRoutes();
		for (const topic of this.manifest.topics) {
			for (const member of topic.subscriptions) await this.enroll(member);
		}
		await this.journal.assertIdle();
		return receipt;
	}
}
