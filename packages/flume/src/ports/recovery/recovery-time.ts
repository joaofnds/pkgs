export interface RecoveryTime {
	now(): number;
	random(): number;
	after(ms: number, wake: () => void): () => void;
}

export const systemRecoveryTime: RecoveryTime = {
	now: () => performance.now(),
	random: Math.random,
	after(ms, wake) {
		const timer = setTimeout(wake, Math.ceil(ms));
		return () => clearTimeout(timer);
	},
};
