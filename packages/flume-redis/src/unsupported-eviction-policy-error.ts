export class UnsupportedEvictionPolicyError extends Error {
	readonly policy: string;

	constructor(policy: string) {
		super(
			`the server's maxmemory-policy is ${policy}, which can evict a topic stream or a record entry silently, and flume needs noeviction or a volatile-* policy`,
		);
		this.name = "UnsupportedEvictionPolicyError";
		this.policy = policy;
	}
}
