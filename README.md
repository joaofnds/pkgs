# pkgs

TypeScript packages, published to GitHub Packages under `@joaofnds`.

| Package | What it does |
| --- | --- |
| [flume](packages/flume/README.md) | Sends events between services through Redis, Valkey or NATS, with retries and a durable copy for each handler |
| [flume-redis](packages/flume-redis/README.md) | Connects flume to Redis or Valkey |
| [flume-nats](packages/flume-nats/README.md) | Connects flume to NATS JetStream |
| [bee](packages/bee/README.md) | Runs the event handlers of a NestJS app as background jobs, on BullMQ |
| [streams-connector](packages/streams-connector/README.md) | Sends events between NestJS apps through Redis streams |
| [throughput](packages/throughput/README.md) | Measures the rate of anything over a moving window |
| [state-markov](packages/state-markov/README.md) | A state machine that draws its next state at random, by weight |

They are ES modules with types, for Node 24 or later and Bun.

## Install

GitHub asks for a token even to install a public package. Create a classic one with the
`read:packages` scope, keep it in the environment variable `GITHUB_TOKEN`, and put these
lines in an `.npmrc` beside your `package.json`:

```ini
@joaofnds:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then install a package by its name:

```sh
bun add @joaofnds/flume
```

## Develop

You need [Bun](https://bun.sh), Node and Docker. The versions are in
[`package.json`](package.json) and [`mise.toml`](mise.toml), and
[mise](https://mise.jdx.dev) installs Bun and Node for you.

```sh
mise install
bun install
bun run test
```

`bun run test` builds what each package needs, checks its types and starts Redis and NATS in
Docker for the suites that use them. For one package, or one test of it:

```sh
bun run nx test @joaofnds/throughput
bun run nx test @joaofnds/throughput -- -t "part of a test's name"
```

Before you push, run `bun run lint`, which fixes format and lint, and `bun run check:node`,
which runs the built packages under Node and compiles the examples of these guides. That
one needs `bun run build` first.

## Release

Write [Conventional Commits](https://www.conventionalcommits.org), because a release reads
them to choose each package's next version. A push to `main` runs the checks alone. To
publish, run the [`commit` workflow](.github/workflows/commit.yaml) on `main` with
`publish` turned on.

[Apache-2.0](LICENSE)
