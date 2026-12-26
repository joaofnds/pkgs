<p align=center>
  <img src="https://i.imgur.com/GPB8q9L.gif" />
</p>

<p align=center>
  Gif taken from <em><a href="https://setosa.io/ev/markov-chains/">Markov chains explained visually, by Victor Powell</a></em>
</p>

# @joaofnds/state-markov

A state machine that draws its next state at random, by weight.

Packages are on GitHub Packages, so [set up its registry](../../README.md#install) first.

```sh
bun add @joaofnds/state-markov
```

```ts
import { StateMarkov } from "@joaofnds/state-markov";

const weather = new StateMarkov({
  sunny: { sunny: 8, cloudy: 2 },
  cloudy: { sunny: 3, cloudy: 4, rainy: 3 },
  rainy: { cloudy: 6, rainy: 4 },
});

console.log(weather.currentState.name); //=> sunny

for (let day = 0; day < 7; day++) {
  weather.transition();
  console.log(weather.currentState.name); //=> sunny, sunny, cloudy, rainy, ...
}
```

It starts at the first state. A weight is a share of its own state's total, so a
state's weights can add up to 1, to 100 or to anything else. Once it reaches a state
with no neighbors, or with weights of 0 alone, it stays there.

The constructor throws when a neighbor is not a state, when a weight is negative or not
finite, and when there are no states.

## The same run twice

It draws from `Math.random` unless you give it something else. Anything with a
`fraction()` of at least 0 and below 1 will do, such as a generator with a seed, or a
fixed answer in a test.

```ts
const alwaysTheFirst = { fraction: () => 0 };

const dry = new StateMarkov(
  { sunny: { sunny: 8, rainy: 2 }, rainy: { sunny: 1 } },
  { random: alwaysTheFirst },
);
```
