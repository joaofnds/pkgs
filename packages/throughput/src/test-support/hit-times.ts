import { Throughput } from "../throughput";

export function hitTimes(throughput: Throughput, times: number) {
	for (let i = 0; i < times; i++) throughput.hit();
}
