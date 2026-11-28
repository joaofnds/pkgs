const endpoint = process.env.WORKSPACE_TEST_BROKER_URL;
if (!endpoint?.startsWith("redis://127.0.0.1:"))
	throw new Error("Run this fixture through its isolated Nx target");
export const REDIS_URL = endpoint;
