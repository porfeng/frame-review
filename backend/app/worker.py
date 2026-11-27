from __future__ import annotations

import json
import os
import time
import threading

from sqlalchemy import select

from .core import Settings
from .db import Database, Job, now
from .engine import Engine


def main():
    settings = Settings.load()
    db = Database(settings)
    lock = (settings.runtime / "worker.lock").open("a+b")
    lock.seek(0)
    if os.name == "nt":
        import msvcrt
        if lock.read(1) == b"":
            lock.write(b"1")
            lock.flush()
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise SystemExit("已有评审 worker 运行；不启动第二个 GPU worker")
    else:
        import fcntl
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    with db.session() as session:
        for job in session.scalars(select(Job).where(Job.status.in_(["running", "pausing", "cancelling"]))):
            job.status = "queued" if job.status == "running" else "paused" if job.status == "pausing" else "cancelled"
            job.updated_at = now()
    engine = Engine(db, settings)
    heartbeat = settings.runtime / "worker.json"
    stopping = threading.Event()

    def pulse():
        while not stopping.is_set():
            heartbeat.write_text(json.dumps({"pid": os.getpid(), "updated": time.time()}), encoding="utf-8")
            stopping.wait(2)

    threading.Thread(target=pulse, daemon=True).start()
    try:
        while True:
            engine.manager.release_idle()
            with db.session() as session:
                job = session.scalar(select(Job).where(Job.status == "queued").order_by(Job.created_at))
                identifier = job.id if job else None
            if identifier:
                try:
                    engine.execute(identifier)
                except Exception as error:
                    engine.record_error(identifier, "worker", str(error))
                    with db.session() as session:
                        row = session.get(Job, identifier)
                        row.status, row.updated_at = "failed", now()
            else:
                time.sleep(.75)
    finally:
        stopping.set()
        engine.manager.close()
        lock.close()


if __name__ == "__main__":
    main()

