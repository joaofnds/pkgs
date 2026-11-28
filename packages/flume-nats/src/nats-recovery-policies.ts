type Reason = "exhausted" | "refused";
type Policy = (
	cause: unknown,
	reason: Reason,
) => "reconnect" | "stop" | undefined;
interface Registration {
	readonly policy: Policy;
}

/** A native redial requires either configured transient recovery or a still-attached host vote. */
export class NatsRecoveryPolicies {
	private readonly registrations = new Set<Registration>();
	private changed?: () => void;
	constructor(
		private readonly transientDefault: boolean,
		private readonly policyFailed: (cause: unknown) => void,
	) {}

	observe(policy: Policy): () => void {
		const registration = { policy };
		this.registrations.add(registration);
		return () => {
			if (!this.registrations.delete(registration)) return;
			this.changed?.();
		};
	}

	decide(
		cause: unknown,
		reason: Reason,
	): { readonly signal: AbortSignal; finish(): void } | undefined {
		const votes = new Map<Registration, "stop" | "reconnect">();
		const attached = (r: Registration) => this.registrations.has(r);
		for (const registration of [...this.registrations.values()]) {
			if (!attached(registration)) continue;
			try {
				const action: unknown = registration.policy(cause, reason);
				if (action === "stop" || action === "reconnect")
					votes.set(registration, action);
				else if (action !== undefined) {
					void Promise.resolve(action).catch(() => {});
					this.policyFailed(
						new TypeError(
							"connection recovery policy must return a synchronous decision",
						),
					);
				}
			} catch (error) {
				this.policyFailed(error);
			}
		}

		const voters = [...votes].filter(([registration]) =>
			attached(registration),
		);
		if (voters.some(([, action]) => action === "stop")) return undefined;
		const configured = reason === "exhausted" && this.transientDefault;
		if (!configured && !voters.length) return undefined;
		const authority = new AbortController();
		const update = () => {
			if (!configured && !voters.some(([r]) => attached(r))) authority.abort();
		};
		this.changed = update;
		return {
			signal: authority.signal,
			finish: () => {
				if (this.changed === update) this.changed = undefined;
			},
		};
	}
}
