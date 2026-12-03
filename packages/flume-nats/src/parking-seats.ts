import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { PublishAdmissionError, RetryDelayPolicy } from "@joaofnds/flume";

export interface ParkingGrant {
	token: string;
	units: number;
	until: number;
	returned?: number;
}
export interface ParkingSeat {
	grant: string;
	allocatedAt: number;
	expires: number;
	released: boolean;
}
export interface ParkingReturn {
	readonly token: string;
	readonly through: number;
	readonly allocatedAt: number;
}
export const idleParkingGrantMs = 100;
const contention = new RetryDelayPolicy({
	initialMs: 4,
	maximumMs: idleParkingGrantMs,
});

export function waitForParkingContention(attempt: number, deadline: number) {
	return delay(
		Math.max(
			0,
			Math.min(
				deadline - performance.now(),
				contention.delay("parking-control", attempt),
			),
		),
	);
}
export interface ParkingAllocation {
	readonly status: "confirmed" | "unknown";
	readonly units: number;
	readonly expires: number;
	readonly pooled: boolean;
	readonly allocatedAt: number;
}

type ReleaseGrants = (
	socket: Socket,
	returns: readonly ParkingReturn[],
	deadline: number,
) => Promise<void>;
interface LocalGrant {
	allocatedAt: number;
	token: string;
	active: number;
	readonly freeSince: number[];
	returned: number;
	confirmed: number;
	expires: number;
	socket: Socket;
	pooled: boolean;
	idle?: ReturnType<typeof setTimeout>;
}

/** One binding pools its granted seats and serializes their native retirement. */
export class ParkingSeats {
	private readonly grants = new Map<string, LocalGrant>();
	private readonly opening = new Map<Socket, Promise<void>>();
	private retiring?: Promise<void>;
	constructor(
		readonly slots: number,
		private readonly maxPending: number,
		private readonly giveBack: ReleaseGrants,
	) {}
	private forgetUnused(grant: LocalGrant) {
		if (
			!grant.active &&
			!grant.freeSince.length &&
			grant.confirmed === grant.returned
		)
			this.grants.delete(grant.token);
	}
	private scheduleIdle(grant: LocalGrant) {
		const oldest = grant.freeSince[0];
		if (oldest === undefined || !grant.pooled) {
			clearTimeout(grant.idle);
			grant.idle = undefined;
			this.forgetUnused(grant);
			return;
		}
		if (grant.idle) return;
		grant.idle = setTimeout(
			() => {
				grant.idle = undefined;
				const cutoff = performance.now() - idleParkingGrantMs;
				let count = 0;
				while (
					count < grant.freeSince.length &&
					grant.freeSince[count] <= cutoff
				)
					count++;
				if (count) {
					grant.freeSince.splice(0, count);
					grant.returned += count;
					this.drain();
				}
				this.scheduleIdle(grant);
			},
			Math.max(1, Math.ceil(oldest + idleParkingGrantMs - performance.now())),
		);
		grant.idle.unref();
	}
	private drain() {
		if (this.retiring) return;
		this.retiring = this.returnPending().finally(() => {
			this.retiring = undefined;
			if ([...this.grants.values()].some((g) => g.returned > g.confirmed))
				this.drain();
		});
	}
	private async returnPending() {
		let attempt = 1;
		while (true) {
			const pending: LocalGrant[] = [];
			const now = performance.now();
			for (const grant of this.grants.values()) {
				if (grant.socket.destroyed || grant.expires <= now) {
					clearTimeout(grant.idle);
					this.grants.delete(grant.token);
				} else if (
					grant.returned > grant.confirmed &&
					(!pending.length || grant.socket === pending[0].socket)
				)
					pending.push(grant);
			}
			if (!pending.length) return;
			const returns = pending.map((g) => ({
				token: g.token,
				through: g.returned,
				allocatedAt: g.allocatedAt,
			}));
			const deadline = Math.min(...pending.map((g) => g.expires));
			try {
				await this.giveBack(pending[0].socket, returns, deadline);
				for (const [i, grant] of pending.entries()) {
					grant.confirmed = returns[i].through;
					this.forgetUnused(grant);
				}
				attempt = 1;
			} catch {
				// A rejection cannot spend credit. An ambiguous write may have spent it:
				// the next CAS reconciles each grant's durable cumulative return.
				await waitForParkingContention(attempt++, deadline);
			}
		}
	}
	async take(
		socket: Socket,
		minimumMs: number,
		acquire: (
			token: string,
			requested: number,
		) => Promise<ParkingAllocation | undefined>,
	): Promise<ParkingSeat | undefined> {
		const pressureUntil = performance.now() + 4 * idleParkingGrantMs;
		while (true) {
			let active = 0;
			for (const grant of this.grants.values()) {
				if (grant.socket.destroyed || grant.expires <= performance.now()) {
					clearTimeout(grant.idle);
					this.grants.delete(grant.token);
					continue;
				}
				if (grant.socket !== socket) continue;
				active += grant.active;
				if (!grant.freeSince.length) continue;
				if (grant.expires - performance.now() <= minimumMs) {
					clearTimeout(grant.idle);
					grant.idle = undefined;
					grant.returned += grant.freeSince.length;
					grant.freeSince.length = 0;
					this.drain();
					continue;
				}
				// Reuse the most recently released unit so idle surplus can age out.
				grant.freeSince.pop();
				grant.active++;
				this.scheduleIdle(grant);
				return {
					grant: grant.token,
					allocatedAt: grant.allocatedAt,
					expires: grant.expires,
					released: false,
				};
			}
			const opening = this.opening.get(socket);
			if (opening) {
				await opening;
				continue;
			}
			if (this.grants.size >= this.maxPending) {
				if (!this.retiring || performance.now() >= pressureUntil) return;
				await delay(4);
				continue;
			}
			const token = randomUUID();
			const requested = Math.max(1, this.slots - active);
			let admitted = false;
			const opened = acquire(token, requested)
				.then((row) => {
					if (!row) return;
					admitted = row.status === "confirmed";
					this.grants.set(token, {
						socket,
						token,
						active: 0,
						freeSince: Array<number>(admitted ? row.units : 0).fill(
							performance.now(),
						),
						returned: admitted ? 0 : row.units,
						confirmed: 0,
						allocatedAt: row.allocatedAt,
						expires: row.expires,
						pooled: row.pooled,
					});
					if (!admitted) this.drain();
				})
				.finally(() => {
					this.opening.delete(socket);
				});
			this.opening.set(socket, opened);
			await opened;
			if (!admitted) return;
		}
	}
	async convert(seat: ParkingSeat, record: () => Promise<boolean>) {
		if (seat.released) throw new PublishAdmissionError("reservation");
		// Hold this unit while the CAS is running. An ambiguous conversion cannot
		// also be returned, but an independently recorded decision used no unit.
		seat.released = true;
		let spent = true;
		try {
			spent = await record();
		} finally {
			this.finish(seat, spent);
		}
	}
	release(seat: ParkingSeat) {
		if (seat.released) return;
		seat.released = true;
		this.finish(seat, false);
	}
	private finish(seat: ParkingSeat, burn: boolean) {
		const grant = this.grants.get(seat.grant);
		if (!grant) return;
		grant.active--;
		if (!burn) {
			if (grant.pooled) grant.freeSince.push(performance.now());
			else {
				grant.returned++;
				this.drain();
			}
		}
		this.scheduleIdle(grant);
	}
}
