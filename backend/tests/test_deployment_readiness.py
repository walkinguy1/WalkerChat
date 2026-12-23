from unittest.mock import AsyncMock, MagicMock

from fastapi import Response

from app.api import health


async def test_readiness_reports_unavailable_database(monkeypatch):
    context = MagicMock()
    context.__aenter__ = AsyncMock(side_effect=RuntimeError("connection failed"))
    context.__aexit__ = AsyncMock()
    monkeypatch.setattr(health, "SessionLocal", lambda: context)
    response = Response()
    result = await health.readiness_check(response)
    assert response.status_code == 503
    assert result["status"] == "not_ready"
    assert "connection failed" not in str(result)


async def test_readiness_reports_available_dependencies(monkeypatch):
    session = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock()
    monkeypatch.setattr(health, "SessionLocal", lambda: context)
    monkeypatch.setattr(health.manager, "redis", AsyncMock())
    response = Response()
    result = await health.readiness_check(response)
    assert response.status_code == 200
    assert result["status"] == "ready"
