"""Check database reachability and Alembic revision without changing the database."""

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from alembic.config import Config
from alembic.script import ScriptDirectory
from alembic.runtime.migration import MigrationContext
from sqlalchemy import text

from app.core.database import engine, verify_database_schema
from app.core.storage import s3_client
from app.core.config import get_settings


async def main() -> int:
    try:
        config = Config("alembic.ini")
        heads = set(ScriptDirectory.from_config(config).get_heads())
        async with engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
            revisions = await connection.run_sync(
                lambda sync: set(MigrationContext.configure(sync).get_current_heads())
            )
        if revisions != heads:
            print("Database migration revision does not match the application head.")
            return 1
        await verify_database_schema()
        async with s3_client() as client:
            await client.head_bucket(Bucket=get_settings().media_bucket or "walkerchat-media")
        print("Database revision and object storage are available.")
        return 0
    except Exception:
        print("Deployment preflight failed. Review configuration locally.")
        return 1
    finally:
        await engine.dispose()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
