import { readFileSync } from "node:fs";
import { type GcPause, type OfferMark, offerStalls } from "./workload-pacing";

const schedstat = "/proc/thread-self/schedstat";

export class OfferThreadMeter {
	private readonly marks: OfferMark[] = [];
	private readonly gcPauses: GcPause[] = [];
	private readonly reportsRunQueue = process.platform === "linux";
	private readonly gc = new PerformanceObserver((list) => {
		for (const entry of list.getEntries())
			this.gcPauses.push({ at: entry.startTime, ms: entry.duration });
	});

	constructor() {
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

	stalls() {
		this.gc.disconnect();
		return offerStalls(this.marks, this.gcPauses, 10);
	}
}

function runQueueNs() {
	return Number(readFileSync(schedstat, "utf8").split(" ")[1]);
}
