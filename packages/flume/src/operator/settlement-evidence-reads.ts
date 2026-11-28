import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { SettlementEvidenceReadError } from "./settlement-evidence-read-error";

// Keep the transaction live even when an uncooperative provider returns an
// unreachable pending promise. Only physical completion or process exit releases it.
const outstanding = new Set<DatabaseSync>();

export type SettlementEvidenceRead = <T>(
	lookup: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

/** The journal writer may return at the deadline. SQLite keeps the separate read
 * permit until the host promise settles, including across local operators. */
export class SettlementEvidenceReads {
	private readonly uri: string;
	private readonly timeoutMs: number;
	constructor(
		directory: string,
		options: { readonly timeoutMs?: number } = {},
	) {
		this.timeoutMs = options.timeoutMs === undefined ? 5000 : options.timeoutMs;
		if (
			!Number.isSafeInteger(this.timeoutMs) ||
			this.timeoutMs < 1 ||
			this.timeoutMs > 2147483647
		)
			throw new InvalidFlumeConfigurationError(
				"settlementEvidence.timeoutMs",
				"an integer from 1 through 2147483647",
			);
		const url = pathToFileURL(join(directory, "evidence.sqlite"));
		url.searchParams.set("mode", "rw");
		this.uri = url.href;
	}

	/** One time budget for all host reads in a single trim or purge, including revalidation. */
	budget(): SettlementEvidenceRead {
		let remaining = this.timeoutMs;
		return async (lookup) => {
			if (remaining <= 0) throw new SettlementEvidenceReadError("timeout");
			const started = performance.now();
			try {
				return await this.read(lookup, started + remaining);
			} finally {
				remaining -= performance.now() - started;
			}
		};
	}

	private async read<T>(
		lookup: (signal: AbortSignal) => Promise<T>,
		deadline: number,
	): Promise<T> {
		const permit = new DatabaseSync(this.uri, { timeout: 0 });
		try {
			permit.exec("BEGIN IMMEDIATE");
			if (permit.prepare("SELECT singleton FROM reader").get()?.singleton !== 1)
				throw new Error("Invalid settlement evidence permit");
		} catch (cause) {
			permit.close();
			if (
				typeof cause === "object" &&
				cause !== null &&
				"errcode" in cause &&
				cause.errcode === 5
			)
				throw new SettlementEvidenceReadError("busy", cause);
			throw cause;
		}
		outstanding.add(permit);
		const controller = new AbortController();
		const timeout = new SettlementEvidenceReadError("timeout");
		const expired = Promise.withResolvers<never>();
		const abort = () => {
			expired.reject(timeout);
			controller.abort(timeout);
		};
		const timer = setTimeout(
			abort,
			Math.max(0, Math.ceil(deadline - performance.now())),
		);
		try {
			const physical = Promise.resolve()
				.then(() => {
					if (performance.now() >= deadline) throw timeout;
					return lookup(controller.signal);
				})
				.finally(() => {
					try {
						permit.close();
					} finally {
						outstanding.delete(permit);
					}
				});
			const result = await Promise.race([physical, expired.promise]);
			if (performance.now() >= deadline) {
				controller.abort(timeout);
				throw timeout;
			}
			return result;
		} finally {
			clearTimeout(timer);
		}
	}
}
