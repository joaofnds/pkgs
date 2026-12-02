import { existsSync, readFileSync } from "node:fs";
import { type GcPause, type OfferMark, offerStalls } from "./workload-pacing";

const schedstat = "/proc/thread-self/schedstat";

export class OfferThreadMeter {
	private readonly marks: OfferMark[] = [];
	private readonly reportsRunQueue = existsSync(schedstat);
	private readonly gcPauses?: GcPause[];
	private readonly gc?: PerformanceObserver;

	constructor() {
		if (!PerformanceObserver.supportedEntryTypes.includes("gc")) return;

		const gcPauses: GcPause[] = [];
		this.gcPauses = gcPauses;
		this.gc = new PerformanceObserver((list) => {
			for (const entry of list.getEntries())
				gcPauses.push({ at: entry.startTime, ms: entry.duration });
		});
		this.gc.observe({ entryTypes: ["gc"] });
	}

	mark(at: number) {
		const cpu = process.threadCpuUsage();
		const cpuMs = (cpu.user + cpu.system) / 1000;

		this.marks.push(
			this.reportsRunQueue
				? { at, cpuMs, runQueueMs: runQueueNs() / 1e6 }
				: { at, cpuMs },
		);
	}

	stop() {
		this.gc?.disconnect();
		return offerStalls({
			marks: this.marks,
			gcPauses: this.gcPauses,
			limit: 10,
		});
	}
}

function runQueueNs() {
	return Number(readFileSync(schedstat, "utf8").split(" ")[1]);
}
