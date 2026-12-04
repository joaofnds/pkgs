export function brokerUrl(): string {
	const url = process.env.WORKSPACE_TEST_BROKER_URL;
	if (!url?.startsWith("nats://"))
		throw new Error(
			"WORKSPACE_TEST_BROKER_URL must name the isolated NATS server this suite runs against",
		);

	return url;
}
