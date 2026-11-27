from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description="Frame · 本地图片评审")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve")
    serve.add_argument("--port", type=int, default=8765)
    request = sub.add_parser("request", help="Agent 可调用的结构化本地接口")
    request.add_argument("method", choices=["GET", "POST", "PATCH"])
    request.add_argument("path", help="仅 /api/ 下的本地业务接口")
    request.add_argument("--body-file", type=Path)
    request.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    from .core import Settings
    settings = Settings.load()
    settings.initialize()
    if args.command == "serve":
        import uvicorn
        from .processes import ChildProcessGroup
        process = subprocess.Popen([sys.executable, "-m", "backend.app.worker"], cwd=settings.root,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        try:
            group = ChildProcessGroup(process)
        except Exception:
            process.terminate()
            raise
        try:
            uvicorn.run("backend.app.api:app", host="127.0.0.1", port=args.port, access_log=False)
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
            group.close()
    else:
        import httpx
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        if not args.path.startswith("/api/") or ".." in args.path or "://" in args.path:
            parser.error("只允许本地 /api/ 业务路径")
        body = json.loads(args.body_file.read_text(encoding="utf-8-sig")) if args.body_file else None
        response = httpx.request(args.method, f"http://127.0.0.1:{args.port}{args.path}", json=body,
                                headers={"X-Review-Token": settings.token}, timeout=300, trust_env=False)
        print(json.dumps(response.json(), ensure_ascii=False))
        if response.is_error:
            raise SystemExit(1)


if __name__ == "__main__":
    main()

