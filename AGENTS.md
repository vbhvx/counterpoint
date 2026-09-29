<!-- senior-loop -->
# Counterpoint
A spot exchange you can trust under concurrency:

## Stack
React, Vite, Fastify, PostgreSQL (`pg`), TypeScript, Zod, Vitest

## Run locally
```bash
npm install
cp -n .env.example .env   # then fill it in
eval "$(bash scripts/pg-local.sh start)"
npm run dev
```

## Check your work
```bash
npm test
npm run typecheck
# focused: test:engine, test:server
```
Server tests WIPE `TEST_DATABASE_URL`. `eval "$(bash scripts/pg-local.sh start)"` gives a throwaway one.

## Layout
- `apps/`: bots, server, web
- `bench/`
- `packages/`: engine
- `scripts/`

## Rules
- Before writing code, explain your plan in plain English and wait for my OK.
- Make small changes: one slice a user can do end to end, readable in about two minutes.
- Never delete or rewrite files I did not mention.
- No new libraries, and no changes to stored data shapes, without asking.
- If the same bug survives two fixes, stop and tell me what you learned so I can restart clean.
- Money and quantities are stored as integer minor units (`amount_cents`) and exact decimals (`price`, `amount`). Keep each column's type and never do this math in floating point.
- In your summary, point me to every changed line that touches money, deletes or reshapes data, controls access, or sends data outside the app.

## Done means
Tests and typecheck pass where the project has them, and I have opened the page and seen it work.
