import { FaultProxy } from "@joaofnds/flume-test-support";

export function dropFirstLogin(proxy: FaultProxy): void {
	let connections = 0;

	proxy.filterConnections(() => {
		connections += 1;
		const isFirst = connections === 1;

		return {
			request: (chunk) => (isFirst ? Buffer.alloc(0) : chunk),
			reply: (chunk) => chunk,
		};
	});
}
