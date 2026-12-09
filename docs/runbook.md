# Runbook

## Start

```bash
eval "$(bash scripts/pg-local.sh start)"   # or point DATABASE_URL at any Postgres 16
npm install && npm run build
ADMIN_TOKEN=$(openssl rand -hex 16) node apps/server/dist/main.js
```

On boot, the server:

1. migrates;
2. takes the writer lock;
3. recovers: latest snapshot, then a hash check, then replay of the tail;
4. logs `{"msg":"recovered", snapshotSeq, replayed, hash, ms, violations}`;
5. serves.

## Recover after a crash

Restart the process. There is nothing else to do: acknowledged orders are in `commands`, and
recovery replays them. Check:

- the `recovered` log line: `violations` should be `0`;
- `GET /v1/admin/invariants` (`x-admin-token`): `ok: true`;
- `POST /v1/replay/verify`: `equal: true`.

If a snapshot is corrupt, recovery ignores it (its hash does not verify) and replays from seq 0.

## Halt a market

```bash
curl -XPOST localhost:8080/v1/admin/markets/SIM-CRD/status -H "x-admin-token: $ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"status":"halted"}'
```

| Status | Effect |
|---|---|
| `halted` | Rejects new orders (`MARKET_HALTED`). Cancels still work and the book is kept. |
| `closed` | Cancels every open order and releases its funds. |
| `open` | Resumes trading. |

Each change is a logged command, so replay reproduces it.

## Alerts worth wiring (not wired: no hosting)

- `/v1/admin/invariants` not ok.
- `lastRecovery.violations > 0`.
- The writer's `commitFailures` increasing.
- `queueDepth` near `maxQueue` (20,000). Past that, `503 BUSY` is backpressure.
- Market data `slowConsumerDisconnects` spiking.

## Two servers on one database

The second one exits with `WriterLockedError`. That is intended: one writer.
