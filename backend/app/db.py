from __future__ import annotations

from contextlib import closing, contextmanager
from datetime import datetime, timezone
from uuid import uuid4
import sqlite3

from sqlalchemy import JSON, Boolean, Float, Integer, String, Text, create_engine, event
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

from .core import Settings


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid4().hex[:16]}"


class Base(DeclarativeBase):
    pass


class Asset(Base):
    __tablename__ = "assets"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    path: Mapped[str] = mapped_column(Text)
    name: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String, index=True)
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    format: Mapped[str] = mapped_column(String)
    metadata_json: Mapped[dict] = mapped_column(JSON, default=dict)
    parent_id: Mapped[str | None] = mapped_column(String, nullable=True)
    selected: Mapped[bool] = mapped_column(Boolean, default=False)
    tags: Mapped[list] = mapped_column(JSON, default=list)
    created_at: Mapped[str] = mapped_column(String, default=now)


class LibraryRemoval(Base):
    """A soft removal from the library; source files and history stay intact."""
    __tablename__ = "library_removals"
    asset_id: Mapped[str] = mapped_column(String, primary_key=True)
    removed_at: Mapped[str] = mapped_column(String, default=now)
    reason: Mapped[str] = mapped_column(String, default="user")


class AssetLocation(Base):
    """Known locations of byte-identical content; never merge asset lineage or labels."""
    __tablename__ = "asset_locations"
    sha256: Mapped[str] = mapped_column(String, primary_key=True)
    path: Mapped[str] = mapped_column(Text, primary_key=True)
    first_seen: Mapped[str] = mapped_column(String, default=now)


class ReviewObservation(Base):
    """Immutable first-look record, scoped to one external review claim."""
    __tablename__ = "review_observations"
    id: Mapped[str] = mapped_column(String, unique=True, default=lambda: new_id("observation"))
    request_id: Mapped[str] = mapped_column(String, primary_key=True)
    claim_id: Mapped[str] = mapped_column(String, primary_key=True)
    image_id: Mapped[str] = mapped_column(String, primary_key=True)
    content: Mapped[dict] = mapped_column(JSON)
    source_sha256: Mapped[str] = mapped_column(String)
    created_at: Mapped[str] = mapped_column(String, default=now)
    context_revealed_at: Mapped[str | None] = mapped_column(String, nullable=True)


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    name: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String, index=True, default="queued")
    plan: Mapped[dict] = mapped_column(JSON)
    asset_ids: Mapped[list] = mapped_column(JSON)
    outputs: Mapped[dict] = mapped_column(JSON, default=dict)
    errors: Mapped[list] = mapped_column(JSON, default=list)
    active_node: Mapped[str | None] = mapped_column(String, nullable=True)
    completed: Mapped[int] = mapped_column(Integer, default=0)
    total: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[str] = mapped_column(String, default=now)
    updated_at: Mapped[str] = mapped_column(String, default=now)


class ReviewBatch(Base):
    __tablename__ = "review_batches"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    name: Mapped[str] = mapped_column(Text)
    created_at: Mapped[str] = mapped_column(String, default=now)
    deleted_at: Mapped[str | None] = mapped_column(String, nullable=True)


class BatchJob(Base):
    __tablename__ = "batch_jobs"
    job_id: Mapped[str] = mapped_column(String, primary_key=True)
    batch_id: Mapped[str] = mapped_column(String, index=True)


class BatchAssessment(Base):
    __tablename__ = "batch_assessments"
    batch_id: Mapped[str] = mapped_column(String, primary_key=True)
    job_id: Mapped[str] = mapped_column(String, primary_key=True)
    node_id: Mapped[str] = mapped_column(String, primary_key=True)
    assessment_id: Mapped[str] = mapped_column(String, primary_key=True)
    used_at: Mapped[str] = mapped_column(String, default=now)


class NodeRun(Base):
    __tablename__ = "node_runs"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    job_id: Mapped[str] = mapped_column(String, index=True)
    node_id: Mapped[str] = mapped_column(String)
    status: Mapped[str] = mapped_column(String, default="queued")
    output: Mapped[dict] = mapped_column(JSON, default=dict)
    metrics: Mapped[dict] = mapped_column(JSON, default=dict)
    started_at: Mapped[str | None] = mapped_column(String, nullable=True)
    finished_at: Mapped[str | None] = mapped_column(String, nullable=True)


class Assessment(Base):
    __tablename__ = "assessments"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    asset_id: Mapped[str] = mapped_column(String, index=True)
    model_id: Mapped[str] = mapped_column(String)
    task: Mapped[str] = mapped_column(String)
    cache_key: Mapped[str] = mapped_column(String, unique=True)
    score: Mapped[float | None] = mapped_column(Float, nullable=True)
    raw_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    evidence: Mapped[dict] = mapped_column(JSON, default=dict)
    provenance: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String, default=now)


class Crop(Base):
    __tablename__ = "crops"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    asset_id: Mapped[str] = mapped_column(String, index=True)
    box: Mapped[list] = mapped_column(JSON)
    origin: Mapped[str] = mapped_column(String)
    provenance: Mapped[dict] = mapped_column(JSON, default=dict)
    rendition_id: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[str] = mapped_column(String, default=now)


class Artifact(Base):
    __tablename__ = "artifacts"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    job_id: Mapped[str] = mapped_column(String, index=True)
    kind: Mapped[str] = mapped_column(String)
    path: Mapped[str] = mapped_column(Text)
    metadata_json: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[str] = mapped_column(String, default=now)


class AgentReview(Base):
    __tablename__ = "agent_reviews"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    job_id: Mapped[str] = mapped_column(String, index=True)
    content: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String, default=now)


class InputPreparation(Base):
    __tablename__ = "input_preparations"
    asset_id: Mapped[str] = mapped_column(String, primary_key=True)
    content_kind: Mapped[str] = mapped_column(String, default="photo", index=True)
    scan_mode: Mapped[bool] = mapped_column(Boolean, default=False)
    rotation: Mapped[int] = mapped_column(Integer, default=0)
    region: Mapped[list] = mapped_column(JSON, default=lambda: [0., 0., 1., 1.])
    confirmed: Mapped[bool] = mapped_column(Boolean, default=False)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    manual_overrides: Mapped[dict] = mapped_column(JSON, default=dict)
    suggestions: Mapped[dict] = mapped_column(JSON, default=dict)
    normalized_asset_id: Mapped[str | None] = mapped_column(String, nullable=True, index=True)
    rendered_signature: Mapped[str | None] = mapped_column(String, nullable=True)
    updated_at: Mapped[str] = mapped_column(String, default=now)


class Database:
    def __init__(self, settings: Settings):
        settings.initialize()
        self.engine = create_engine(f"sqlite:///{settings.runtime / 'db' / 'review.sqlite3'}", connect_args={"timeout": 30})

        @event.listens_for(self.engine, "connect")
        def sqlite_options(connection, _):
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA foreign_keys=ON")
            connection.execute("PRAGMA busy_timeout=30000")

        self.sessions = sessionmaker(self.engine, expire_on_commit=False)
        database_path = settings.runtime / "db" / "review.sqlite3"
        with self.engine.connect() as connection:
            version = connection.exec_driver_sql("PRAGMA user_version").scalar()
        if version > 4:
            raise RuntimeError("数据库版本高于当前程序；请使用匹配版本，不自动降级")
        if version in (1, 2, 3):
            backups = settings.runtime / "db" / "backups"
            backups.mkdir(exist_ok=True)
            with closing(sqlite3.connect(str(database_path))) as source, closing(sqlite3.connect(
                    str(backups / f"before-v4-{new_id('backup')}.sqlite3"))) as destination:
                source.backup(destination)
        with self.engine.begin() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            version = connection.exec_driver_sql("PRAGMA user_version").scalar()
            if version > 4:
                raise RuntimeError("数据库版本高于当前程序；请使用匹配版本，不自动降级")
            Base.metadata.create_all(connection)
            from .preparation import populate_profiles
            # API and worker start independently. Backfill under the same writer lock so
            # they cannot both insert a profile for an existing source asset.
            with self.sessions(bind=connection) as session:
                populate_profiles(self, session)
                session.flush()
                from .batches import backfill_batches
                backfill_batches(session)
                session.flush()
            connection.exec_driver_sql("INSERT OR IGNORE INTO asset_locations (sha256,path,first_seen) SELECT sha256,path,created_at FROM assets")
            connection.exec_driver_sql("PRAGMA user_version=4")

    @contextmanager
    def session(self):
        with self.sessions() as session:
            try:
                yield session
                session.commit()
            except Exception:
                session.rollback()
                raise


def row_dict(row) -> dict:
    return {column.name: getattr(row, column.name) for column in row.__table__.columns}

