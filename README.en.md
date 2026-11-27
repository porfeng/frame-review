<div align="center">

# Frame Review

**Local Photo Review Workbench · Batch Culling, Model-Specific Scoring, Built-in Agent Skills & Traceable Exports**

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.12-3776AB.svg)](#quick-start-on-windows)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#quick-start-on-windows)
[![Local-First](https://img.shields.io/badge/Architecture-Local--First-2EA043.svg)](#key-features)
[![Agent Skills](https://img.shields.io/badge/Agent_Skills-Built--in-8B5CF6.svg)](#agent-workflows-and-visual-review)

[简体中文](README.md) · **English**

[Key Features](#key-features) · [Screenshots](#screenshots) · [Quick Start](#quick-start-on-windows) · [Modes & Models](#modes-and-models) · [Agent Skills](#agent-workflows-and-visual-review) · [Development](#development)

</div>

---

A local-first workbench for photo culling and batch image review. Import a shoot, narrow the shortlist with separate technical quality and aesthetic scores, hand borderline picks to a vision agent for visual verification, and export starred keepers alongside a traceable offline report.

![Culling workspace showing three photos, model-specific scores, and recommendations from two vision agents](docs/screenshots/workspace.png)

<p align="center"><sub>Sort a batch by individual model scores, inspect suggestions from multiple agents, and star the exact versions to export.</sub></p>

## Key Features

- **Independent per-model scores, no blended black-box total**: Technical quality (TOPIQ) and aesthetic scores (Q-ReAlign / AP V2.5) are displayed, filtered, and sorted separately without overwriting one another.
- **Blind-first vision agent review**: External vision agents inspect actual image versions and seal independent observations before consulting prior scores; agent verdicts, human checks, and user stars are strictly separated and never auto-mutate your picks.
- **Read-only originals with strict version isolation**: Originals, standardized copies, and crop candidates each keep their own scores and reviews. Exports preserve original filenames by default (crops receive `_cropN`).
- **Works without a GPU**: Manual import, culling, side-by-side comparison, cropping, external agent review, and reporting all run in External Agent / Manual mode—no GPU, model weights, or PyTorch required.

## Screenshots

| Lightbox & Multi-Agent Visual Review | Side-by-Side Comparison |
| :---: | :---: |
| [![A photo preview with separate reviews from two agents](docs/screenshots/visual-review.png)](docs/screenshots/visual-review.png) | [![Two photos and their model scores side by side](docs/screenshots/compare.png)](docs/screenshots/compare.png) |
| Switch image versions in the lightbox, expand per-model critiques, or log human reviews | Compare framing and individual model scores side by side, then star your keeper directly |

<div align="center">

<a href="docs/screenshots/export.png">
  <img src="docs/screenshots/export.png" alt="Export two selected photos and a report for the full batch" width="640" />
</a>

<sub>Unified export of starred photos and offline HTML / CSV / JSON reports. Demo photos appear in these screenshots with permission.</sub>

</div>

## Quick Start on Windows

### Option 1: Recommended for Most Users (No Node.js Required)

1. Install **Python 3.12** (check `Add python.exe to PATH` during setup).
2. Download the latest Windows prebuilt archive (e.g. `frame-review-v0.1.0-windows.zip`, which bundles the prebuilt frontend) from [**GitHub Releases**](https://github.com/porfeng/frame-review/releases) and extract it.
3. Double-click **`一键安装.bat`** and choose your mode in the setup wizard.
4. Double-click **`启动评审.bat`**, keep the terminal open, and visit `http://127.0.0.1:8765` (use the top-bar toggle to switch the UI to English).

### Option 2: From Source (Developers)

Requires **Python 3.12** and **Node.js 20+** (for building the frontend):

```powershell
git clone https://github.com/porfeng/frame-review.git
cd frame-review
```

Then double-click **`一键安装.bat`** and **`启动评审.bat`**.

> [!TIP]
> **Want to try it without a GPU?** Pick **External Agent / Manual** in the setup wizard to start culling, comparing, running external agent reviews, and exporting reports immediately—no weights or PyTorch needed.
>
> **Installing via an agent?** Point your host agent to the [agent setup guide (Chinese)](INSTALL_FOR_AGENT.md) so it can inspect Python, GPU availability, and model readiness and configure the environment for you.

## From Import to Export

1. **Import photos**: Supports JPG / JPEG, static PNG, and standard single-page TIFF. Film scans can be checked for orientation and borders first (RAW / DNG support is pending).
2. **Score by model**: Quick scoring uses TOPIQ for technical quality and Q-ReAlign Mini for aesthetics; AP V2.5 is optional. Every model maintains its own scores, filters, and sort order.
3. **Cull and compare**: Open any photo in the lightbox or compare multiple candidates side by side. **Checkboxes** define the scope for the next action; **★ stars** define the exact versions exported. AI crop suggestions are generated as candidates for you to adopt or ignore.
4. **Review borderline picks**: Local Qwen writes aesthetic critiques, while external vision agents verify photos against existing scores and notes. Agent verdicts, human checks, and stars are stored separately.
5. **Export**: Copy starred versions, build an offline report, or run both together into one folder. Reports list results per actual version and model (leaving missing scores blank) in HTML, CSV, and JSON. Re-export anytime after adding new reviews.

## Modes and Models

### Usage Modes

| Mode | Best For |
| --- | --- |
| **External Agent / Manual** (`external`) | Import, cull, crop manually, and export without local model weights. Visual review requires an agent that can open images and call the local API. |
| **CPU Lite** (`cpu`) | Run CPU-compatible local nodes such as TOPIQ image quality. Check the app UI for node readiness. |
| **Local Models** (`local`) | Choose scoring, written critique, and crop suggestion nodes under **Models & Settings** according to your hardware. |

### Supported Local Models

| Model | Role |
| --- | --- |
| **TOPIQ-NR KonIQ** | Technical image quality score |
| **Q-ReAlign Mini 0.8B** | Overall aesthetic reference score (Lite / Pro selectable once installed) |
| **Aesthetic Predictor V2.5** | Overall aesthetic reference score (displayed as raw score × 10) |
| **Qwen3.5-4B GGUF** | Written aesthetic critique and original-vs-crop comparison |
| **Q-Insight Q5_K_M** | On-demand technical image quality diagnosis |
| **FrameLite + Qwen3.5-0.8B backbone** | Proposes crop boxes for preview inside the app |

Model weights are downloaded on demand. See the [model download guide (Chinese)](runtime/models/模型下载说明.md) for upstream sources, required files, and local paths. Local GGUF critiques require a multimodal `llama-server` configured in Settings.

```powershell
# List available model downloads
.\.venv\Scripts\python.exe tools/download_models.py --list

# Download the quick-scoring preset
.\.venv\Scripts\python.exe tools/download_models.py --preset quick
```

## Agent Workflows and Visual Review

Two built-in **Agent Skills** are included and can be synced to your local host from **Models & Settings** or pointed to directly:

| Skill | Purpose | Example Prompt |
| --- | --- | --- |
| **[`frame-review-control`](skills/frame-review-control/SKILL.md)** | Workflow control: run a specific node on selected photos, check progress, and export reports | *"Score only the technical quality for this batch, sort by score, and export a report"* |
| **[`frame-review-final`](skills/frame-review-final/SKILL.md)** | Final visual review: open exact image versions, seal blind observations first, then verify prior scores and save per-image verdicts | *"Review these three photos, check the scores, and tell me which one to keep"* |

> [!NOTE]
> **Privacy & local data boundary**: The workbench listens only on the local loopback address (`127.0.0.1`), stores review data locally, and gates writes behind a per-session token. If you hand images or context to an external agent, that host may send them to its configured model provider.

See the [final visual review protocol (Chinese)](最终视觉复核协议.md) for review fields, evidence scope, and cross-batch history isolation rules.

## Development

The backend uses **FastAPI, SQLite, and a dedicated Python worker**; the frontend uses **React, TypeScript, and Vite**. Install dependencies following the [setup guide (Chinese)](INSTALL_FOR_AGENT.md), then:

**Build frontend and start the server**

```powershell
Set-Location frontend
npm.cmd ci
npm.cmd run build
Set-Location ..
.\.venv\Scripts\python.exe -m backend.app.cli serve
```

**Run tests and API smoke check**

```powershell
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/nodes
```

See the [design and implementation notes (Chinese)](图片评审系统开发方案.md) for architecture details and local data boundaries.

## License

- Frame Review's original code, documentation, and skills are licensed under [Apache-2.0](LICENSE).
- The bundled FrameLite inference code retains its upstream [license](third_party/framelite/LICENSE), [notice](third_party/framelite/NOTICE), and [source record](third_party/framelite/SOURCE.json).
- Model weights are downloaded separately from upstream under their respective terms; see the [model download guide (Chinese)](runtime/models/模型下载说明.md).
