export interface Timer {
	after(ms: number, wake: () => void): () => void;
	/** Like `after`, but the pending wake does not keep the process alive. */
	background(ms: number, wake: () => void): () => void;
	every(ms: number, tick: () => void): () => void;
}
