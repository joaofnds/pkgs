export function replicationInfo(...states: string[]): string {
	return [
		"# Replication",
		"role:master",
		`connected_slaves:${states.length}`,
		...states.map(
			(state, index) =>
				`slave${index}:ip=10.0.0.${index},port=6379,state=${state},offset=0,lag=0`,
		),
		"",
	].join("\r\n");
}
