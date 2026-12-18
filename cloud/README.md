# Rainbow-TV cloud backend

- `newapi/` — scripts that run the **unmodified** official New API release (AGPLv3) and configure it through its public HTTP API. No New API source code lives here.
- `task-service/` — our own service: video generation tasks, billing ledger (hold → charge actual seconds → refund), one-submit-only protection, supplier adapters, mock supplier and tests. Zero npm dependencies; Node ≥ 24.2.

Docs: [docs/cloud/M0-B-test-backend.md](../docs/cloud/M0-B-test-backend.md) · [adding a supplier](../docs/cloud/adding-a-supplier.md) · [test record](../docs/cloud/M0-B-test-record.md)

```bash
cd cloud/task-service && npm test
```
