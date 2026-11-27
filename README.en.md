# Frame Review · Local Photo Review Workbench

[简体中文](README.md) · English

Frame Review is a local workbench for photo culling and batch image review. Import a shoot, use separate image quality and aesthetic scores to narrow the shortlist, ask a vision agent to review the difficult picks, and export selected photos alongside a report that records where each result came from.

- **Cull photos** with model-specific score filters, side-by-side comparison, and stars for the versions you want to export.
- **Run only the steps you need**, including quality scoring, aesthetic scoring, written critiques, crop suggestions, and external visual review.
- **Keep results tied to the right image.** Original files are read-only. Originals, standardized copies, and crop candidates each retain their own scores and reviews.
- **Work without a GPU.** Manual import, culling, cropping, and export work in External Agent / Manual mode without model weights or PyTorch.

## Screenshots

![Culling workspace showing three photos, model-specific scores, and agent recommendations](docs/screenshots/workspace.png)

Within one batch, sort by model, review the agents' suggestions, and star the versions you want to export.

| Side-by-side comparison | Agent visual review | Photo and report export |
| --- | --- | --- |
| [![Two photos and their model scores side by side](docs/screenshots/compare.png)](docs/screenshots/compare.png) | [![A photo preview with separate reviews from two agents](docs/screenshots/visual-review.png)](docs/screenshots/visual-review.png) | [![Export two selected photos and a report for the full batch](docs/screenshots/export.png)](docs/screenshots/export.png) |

Demo photos appear in these screenshots with permission.

## Quick start on Windows

1. Install Python 3.12. A source checkout without `frontend/dist/index.html` also needs Node.js 20+ and npm. A Windows release package with a prebuilt frontend can skip Node.js.
2. Double-click **`一键安装.bat`** (Install). Choose External Agent / Manual to try culling and reporting. Choose a local mode and download the weights you need for model-based scoring.
3. Double-click **`启动评审.bat`** (Start Frame Review), leave the window running, and open the [local workbench](http://127.0.0.1:8765). Use the language control in the app to switch to English.

To install with an agent, point it to the [agent setup guide (Chinese)](INSTALL_FOR_AGENT.md). It covers checking Python, GPU availability and model readiness, and configuring the selected mode.

## From import to export

1. **Import photos.** Frame Review supports JPG/JPEG, static PNG, and standard single-page TIFF. For film scans, you can check orientation and borders first. RAW/DNG support is pending.
2. **Score by model.** Quick scoring can use TOPIQ for image quality and Q-ReAlign Mini for aesthetics. AP V2.5 is optional. Each model has its own scores, filters, and sort order.
3. **Make your picks.** Open a photo at a larger size or compare several side by side. Check the exact versions you want to process next, and star the versions you want to export. Crop suggestions are candidates you can choose to adopt.
4. **Review borderline picks.** Local Qwen can write aesthetic critiques. An external vision agent can inspect the photos and check existing scores or critiques against the visible evidence. Agent suggestions, human checks, and stars are recorded separately.
5. **Export.** From the project page, copy starred versions, generate a report, or do both. Reports identify the versions and models used, with blank entries for missing scores. Offline reports include HTML, CSV, and JSON. Re-export to capture any new reviews.

## Modes and models

| Mode | What it runs |
| --- | --- |
| External Agent / Manual (`external`) | Import, cull, crop manually, and export without local model weights. Visual review requires an agent that can open images and call the local service. |
| CPU Lite (`cpu`) | Run CPU-compatible scoring such as TOPIQ. Check the app for the availability of other steps. |
| Local Models (`local`) | Choose scoring, written critique, and cropping steps under Models & Settings based on your hardware and installed weights. |

| Model | Role |
| --- | --- |
| TOPIQ-NR KonIQ | Technical image quality score |
| Q-ReAlign Mini 0.8B | Overall aesthetic reference score. Lite and Pro are available once their weights are installed. |
| Aesthetic Predictor V2.5 | Overall aesthetic reference score. The app displays the raw score multiplied by 10. |
| Qwen3.5-4B GGUF | Written aesthetic critique and comparison of original and cropped versions |
| Q-Insight Q5_K_M | Optional technical image quality diagnosis |
| FrameLite with a Qwen3.5-0.8B backbone | Proposes crop boxes for the app to preview |

Download model weights as needed. See the [model download guide (Chinese)](runtime/models/模型下载说明.md) for upstream sources, required files, and local directories. Local GGUF critiques require a multimodal `llama-server` configured in Settings.

```powershell
.\.venv\Scripts\python.exe tools/download_models.py --list
.\.venv\Scripts\python.exe tools/download_models.py --preset quick
```

## Agent workflows and visual review

- The [workflow control skill](skills/frame-review-control/SKILL.md) lets an agent run a specific step for selected photos, check progress, and export results. Try “Score only the technical image quality for this batch, sort by score, and export a report.”
- The [final visual review skill](skills/frame-review-final/SKILL.md) lets an agent open the exact versions, record its own observations before consulting earlier scores, and write results back to the same project. Try “Review these three photos and tell me which one you would keep.”
- Create a review request from the browser and copy the handoff instructions to a vision-capable agent. The app can dispatch to supported local hosts. A text-only agent can summarize existing records. Visual review requires actually opening the images.
- The app listens on the local loopback interface and stores review records locally. When you share images or records with an external agent, that agent may transfer them to the service it uses.

See the [final visual review protocol (Chinese)](最终视觉复核协议.md) for review fields, evidence scope, and rules for using prior ratings.

## Development

The backend uses FastAPI, SQLite, and a separate Python worker. The frontend uses React, TypeScript, and Vite. Follow the [setup guide (Chinese)](INSTALL_FOR_AGENT.md) to install dependencies, then build the frontend and start the service:

```powershell
Set-Location frontend
npm.cmd ci
npm.cmd run build
Set-Location ..
.\.venv\Scripts\python.exe -m backend.app.cli serve
```

```powershell
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/nodes
```

See the [design and implementation notes (Chinese)](图片评审系统开发方案.md) for architecture and local data handling.

## License

Frame Review's original code, documentation, and skills use [Apache-2.0](LICENSE).

The bundled FrameLite inference code retains its upstream [license](third_party/framelite/LICENSE), [notice](third_party/framelite/NOTICE), and [source record](third_party/framelite/SOURCE.json). Model weights are downloaded separately under their respective terms. [Model sources (Chinese)](runtime/models/模型下载说明.md)
