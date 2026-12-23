export function inTurn<T>(...answers: readonly [T, ...T[]]): () => T {
	let asked = -1;
	return () => {
		asked = Math.min(asked + 1, answers.length - 1);

		return answers[asked];
	};
}
