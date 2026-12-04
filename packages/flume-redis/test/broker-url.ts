export function brokerUrl(): string {
	const url = process.env.WORKSPACE_TEST_BROKER_URL;
	if (!url?.startsWith("redis://"))
		throw new Error(
			"WORKSPACE_TEST_BROKER_URL must name the isolated Redis this suite runs against",
		);

	return url;
}
