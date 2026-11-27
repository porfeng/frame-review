# Agent 一键部署指南（INSTALL_FOR_AGENT）

本指南面向能在本机运行命令的 Agent。首版以 Windows 为主要安装环境，其他系统可参考手动安装步骤。

> **普通用户最简用法**：把下面这句话直接复制发给你正在使用的 Agent：
> ```text
> 请先阅读当前仓库的 INSTALL_FOR_AGENT.md，检测我电脑的系统、Python 与显卡，
> 帮我推荐并部署最合适的模式，建好 .venv 虚拟环境、安装依赖、构建前端，
> 询问我是否需要下载推荐的本地模型权重，最后启动服务并跑通 /api/health 与 /api/models 自检。
> ```

---

## 1. 部署前安全边界（Agent 必须遵守）

- **不修改用户其他 Agent 的全局配置**（不改 `~/.codex/config.toml`、不覆盖用户已有系统 Python）。
- **所有 Python 依赖装在项目独立 `.venv/` 中**。
- **不未经确认偷偷下载 GB 级权重**：向用户确认所选档位后，再运行 `tools/download_models.py`（国内网络默认建议加 `--mirror`）。
- **原图始终只读**；服务只监听本机 `127.0.0.1:8765`。

---

## 2. 按本机硬件推荐安装档位

先执行硬件探测：
- Windows: `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader`
- macOS / Linux: `nvidia-smi` 或 `system_profiler SPDisplaysDataType`

| 本机条件 | 推荐档位 | 依赖文件 | 推荐模型（按需下载） |
|---|---|---|---|
| **无 NVIDIA 独显 / 轻薄本 / Mac** | **档位 1：外部 Agent / 纯手动模式**（`usage_mode="external"`） | 仅 `requirements-core.txt`（无需 PyTorch） | 无需下载任何模型，直接由当前视觉 Agent 看图复核 + 网页选片导出 |
| **无独显但想跑轻量画质分** | **CPU 精简模式**（`usage_mode="cpu"`） | CPU 版 PyTorch + `requirements-runtime.txt` | `topiq_nr`（181 MB） |
| **NVIDIA 独显 6–8 GB 显存** | **档位 2：本地快速评分推荐档**（`usage_mode="local"`） | CUDA 12.4 PyTorch + `requirements-runtime.txt` | `topiq_nr` + `qrealign_mini`（`--preset quick`）或加 `aesthetic_predictor`（`--preset dual`） |
| **NVIDIA 独显 ≥ 8–12 GB 显存** | **档位 3：完整本地模式**（`usage_mode="local"`） | 同上 + 可选 `llama-server`（用于 Qwen3.5 GGUF） | `--preset full`（含 FrameLite 裁剪与 Qwen3.5 文字点评） |

---

## 3. 标准安装步骤

### 第一步：创建独立虚拟环境 `.venv`（推荐 Python 3.12）
```powershell
# Windows
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
```
```bash
# macOS / Linux
python3 -m venv .venv
./.venv/bin/python -m pip install --upgrade pip
```

### 第二步：按所选档位安装 Python 依赖
- **档位 1（外部 Agent / 纯手动模式，最快）**：
  ```powershell
  .\.venv\Scripts\python.exe -m pip install -r requirements-core.txt
  ```
- **档位 2 / 3（本地 GPU 评分）**：
  ```powershell
  .\.venv\Scripts\python.exe -m pip install torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124
  .\.venv\Scripts\python.exe -m pip install -r requirements-runtime.txt
  ```

### 第三步：构建前端（源码安装且缺少 `frontend/dist/index.html` 时）

源码构建需要 Node.js 20+ 和 npm。带预构建前端的 Windows 发布包可以跳过本步。

```powershell
cd frontend
npm ci
npm run build
cd ..
```

### 第四步：按用户确认的档位下载模型（可选）
先查看就绪状态：
```powershell
.\.venv\Scripts\python.exe tools/download_models.py --list
```
根据用户选择下载（国内网络加 `--mirror` 走 `hf-mirror.com`，支持断点续传）：
```powershell
# 推荐快速评分档（TOPIQ + Q-ReAlign Mini，约 2.4 GB）
.\.venv\Scripts\python.exe tools/download_models.py --preset quick --mirror

# 双审美对比档（TOPIQ + Q-ReAlign Mini + Aesthetic Predictor V2.5，约 5.9 GB）
.\.venv\Scripts\python.exe tools/download_models.py --preset dual --mirror

# 完整本地档（再加 FrameLite 裁剪 + Qwen3.5-4B 文字点评）
.\.venv\Scripts\python.exe tools/download_models.py --preset full --mirror
```
> 若启用本地 Qwen3.5 / Q-Insight 文字点评，还需准备支持多模态的 `llama-server`（如 llama.cpp release），并在网页「模型与设置」中填入 `llama-server` 可执行路径（或放到 `runtime/backends/` 下）。不使用本地文字点评（改用外部视觉 Agent 看图）则完全不需要 `llama-server`。

### 第五步：注册本项目 Skills（可选，让用户的 Agent 支持对话操控与看图复核）
本仓库包含两套标准 Skill：
- `skills/frame-review-control/SKILL.md`（对话操控初筛、排序、导出）
- `skills/frame-review-final/SKILL.md`（两阶段盲评看图复核）

按用户当前使用的 Agent 宿主文档提示其加载上述两个目录即可（不要覆盖用户原有其他 Skill）。

### 第六步：启动并自检
- Windows 用户平时直接双击 **`启动评审.bat`**。
- 或命令行启动：
  ```powershell
  .\.venv\Scripts\python.exe -m backend.app.cli serve
  ```
- 自检接口（均应返回 `200 OK`）：
  1. `GET http://127.0.0.1:8765/api/health` → `worker_alive: true`
  2. `GET http://127.0.0.1:8765/api/setup-advice` → 确认推荐模式与当前硬件匹配
  3. `GET http://127.0.0.1:8765/api/models` → 向用户汇报已就绪和未下载的模型清单
  4. 告知用户打开浏览器访问 `http://127.0.0.1:8765` 开始选片。

手动安装后，在「模型与设置」中确认使用方式与用户选定的档位一致。一键安装会为首次安装生成对应配置。
