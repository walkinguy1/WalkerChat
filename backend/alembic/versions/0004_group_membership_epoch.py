"""Add the group membership epoch and per-message epoch.

Revision ID: 0004_group_membership_epoch
Revises: 0003_contacts_and_chat_admin
Create Date: 2026-12-20
"""

from alembic import op
import sqlalchemy as sa

revision = "0004_group_membership_epoch"
down_revision = "0003_contacts_and_chat_admin"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Existing groups start at epoch 0, which clients treat as the legacy key format.
    op.add_column(
        "chats",
        sa.Column("membership_epoch", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column("messages", sa.Column("group_epoch", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("messages", "group_epoch")
    op.drop_column("chats", "membership_epoch")
