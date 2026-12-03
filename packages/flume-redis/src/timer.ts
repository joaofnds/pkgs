export interface Timer {
	after(ms: number, wake: () => void): () => void;
	afterUnref(ms: number, wake: () => void): () => void;
	every(ms: number, tick: () => void): () => void;
}
