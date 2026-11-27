# Pytest and Hermes Service Testing

## Scope and Coverage (`L1` Unit, `L2` Contracts, `L3` Integration)

Python services under Hermes run `pytest` for `L1` unit verification (`85%` minimum coverage), `L2` contract tests (`mise run test:contracts` for Pydantic schemas and Telegram/EMVCo contracts), and `L3` ephemeral local service integration.

```bash
uv run pytest --cov=app --cov-report=term-missing --cov-fail-under=85
```

## RED Phase Patterns (AAA and DAMP)

1. **Test Public Behavior**: Assert on HTTP responses, Pydantic contract outputs, or domain state transitions rather than private helpers.
2. **Use Explicit Fixtures (DAMP)**: Prefer local, readable `pytest` fixtures over global mutable state.
3. **Isolate External I/O at the Boundary**: Fake external HTTP gateways at the client seam; run real serialization, validation, and state-machine logic.

```python
import pytest

@pytest.mark.asyncio
async def test_rejects_expired_webhook_signature(client):
    # Arrange
    headers = {"X-Timestamp": "0"}
    # Act
    response = await client.post("/webhooks/telegram", json={"update_id": 1}, headers=headers)
    # Assert
    assert response.status_code == 401
    assert response.json()["error"] == "expired_signature"
```

## Common Pitfalls

- **Mocking the System Under Test**: Asserting on `mock.assert_called_once()` without checking the returned contract hides broken behavior.
- **Shared Async Event Loops**: Scope async fixtures cleanly so one test cannot leak pending tasks into the next.
- **Skipping Edge Inputs**: Pair happy-path tests with empty payloads, boundary numbers, and malformed headers verified by `mise x bun -- bun .agents/scripts/edge/cli.ts check`.
