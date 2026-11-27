<div align="center">

# Frame Review

**本地图片评审工作台 · 批量选片、分模型评分、内置 Agent Skills 看图复核与可追溯导出**

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.12-3776AB.svg)](#windows-快速开始)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#windows-快速开始)
[![Local-First](https://img.shields.io/badge/Architecture-Local--First-2EA043.svg)](#核心特性)
[![Agent Skills](https://img.shields.io/badge/Agent_Skills-Built--in-8B5CF6.svg)](#agent-对话与视觉复核)

**简体中文** · [English](README.en.md)

[核心特性](#核心特性) · [界面演示](#界面演示) · [Windows 快速开始](#windows-快速开始) · [模式与模型](#使用模式与模型) · [Agent Skills](#agent-对话与视觉复核) · [开发](#开发)

</div>

---

面向摄影选片和批量图像审查的本地工作台。导入一批照片，借助独立的画质分与审美分完成初筛，把拿不准的候选交给视觉 Agent 看图复核，最后导出精选照片与带来源记录的离线报告。

![选片工作台：展示三张照片、独立模型分数与多位 Agent 的复核建议](docs/screenshots/workspace.png)

<p align="center"><sub>在同一个审片项目中按模型独立排序、查看多方 Agent 建议，并用星标决定最终导出的版本。</sub></p>

## 核心特性

- **分模型独立打分，不混算黑盒总分**：技术画质（TOPIQ）与审美参考（Q-ReAlign / AP V2.5）各自独立展示、筛选和排序，不同模型互不覆盖。
- **视觉 Agent 独立盲看 + 证据回写**：支持外部视觉 Agent 先独立看图并封存观察，再对照已有评分与评语给出结论；Agent 建议、人工核查与用户星标严格分轨，不自动改写保留决定。
- **原图只读，版本精准隔离**：原图、标准化副本与裁剪候选各自保存对应的评分和意见，互不串用；导出时默认沿用原文件名（裁剪版自动加 `_cropN`）。
- **低配置 / 无 GPU 也能用**：仅做导入、选片、并排对比、手动裁剪、外部 Agent 复核和导出时，选择「外部 Agent / 纯手动模式」即可，无需显卡、模型权重或 PyTorch。

## 界面演示

| 大图与多模型看图复核 | 并排对比选片 |
| :---: | :---: |
| [![大图旁分别显示两位 Agent 的复核意见](docs/screenshots/visual-review.png)](docs/screenshots/visual-review.png) | [![并排比较两张照片和各模型分数](docs/screenshots/compare.png)](docs/screenshots/compare.png) |
| 大图查看时可按版本切换，逐个展开不同模型的建议或记录人工核查 | 多张照片同屏比较构图与各模型分数，直接打星决定保留版本 |

<div align="center">

<a href="docs/screenshots/export.png">
  <img src="docs/screenshots/export.png" alt="导出两张精选照片与整批评分报告" width="640" />
</a>

<sub>精选与报告一体化导出：复制到选定目录并自动附带 HTML / CSV / JSON 离线报告。演示照片经授权用于截图展示。</sub>

</div>

## Windows 快速开始

### 方式一：普通用户推荐（免装 Node.js）

1. 安装 **Python 3.12**（安装时勾选 `Add python.exe to PATH`）。
2. 前往 [**GitHub Releases**](https://github.com/porfeng/frame-review/releases) 下载最新版 Windows 预构建包（如 `frame-review-v0.1.0-windows.zip`，已内置编译好的前端页面），解压到本地目录。
3. 双击 **`一键安装.bat`**，按提示选择运行模式。
4. 双击 **`启动评审.bat`** 并保持终端窗口运行，在浏览器打开 `http://127.0.0.1:8765`。

### 方式二：从源码安装（开发者）

需要 **Python 3.12** 与 **Node.js 20+**（用于自动构建前端）：

```powershell
git clone https://github.com/porfeng/frame-review.git
cd frame-review
```

随后同样双击 **`一键安装.bat`** 与 **`启动评审.bat`** 即可。

> [!TIP]
> **没有显卡 / 想先零配置体验？** 在安装向导中选择「外部 Agent / 纯手动模式」，无需下载模型权重或安装 PyTorch，即可直接使用选片、对比、外部 Agent 复核和报告导出。
>
> **用 Agent 自动安装？** 把 [部署指南](INSTALL_FOR_AGENT.md) 交给你的 Agent 宿主，它会自动检查 Python、显卡与模型就绪状态并完成环境配置。

## 从导入到导出

1. **导入照片**：支持 JPG / JPEG、静态 PNG、普通单页 TIFF。底片扫描可先检查方向与边框（RAW / DNG 暂未接入）。
2. **按模型评分**：快速评分可使用 TOPIQ 画质与 Q-ReAlign Mini 审美，也可按需开启 AP V2.5；各模型分数独立展示、筛选与排序。
3. **看图选片**：点击放大看图或勾选多张并排对比。**勾选**决定下一步处理范围，**★ 星标**决定最终导出版本；AI 裁剪先生成候选，由你决定是否采用。
4. **按需深度复核**：本地 Qwen 可生成文字审美点评；外部视觉 Agent 可核对已有评分与意见。Agent 建议、人工核查与星标分别独立记录。
5. **导出交付**：在项目页一键复制保留照片、生成评分报告，或两项同时导出。离线报告包含 HTML、CSV 与 JSON，按实际版本和模型列明来源（未评分项留空）；补充复核后可重新导出快照。

## 使用模式与模型

### 运行模式

| 模式 | 适用场景 |
| --- | --- |
| **外部 Agent / 纯手动**（`external`） | 无需本地模型权重即可导入、选片、手动裁剪与导出；看图复核需要能打开图片并调用本机接口的视觉 Agent。 |
| **CPU 精简**（`cpu`） | 运行支持 CPU 的本地节点（如 TOPIQ 画质），其余节点以程序内的就绪提示为准。 |
| **本地模型**（`local`） | 在「模型与设置」中按本机硬件选择评分、文字点评与裁剪节点。 |

### 支持的本地模型

| 模型 | 职责 |
| --- | --- |
| **TOPIQ-NR KonIQ** | 技术画质评分 |
| **Q-ReAlign Mini 0.8B** | 整体审美参考分（Lite / Pro 在权重就绪后可选） |
| **Aesthetic Predictor V2.5** | 整体审美参考分（页面按原始分数 × 10 显示） |
| **Qwen3.5-4B GGUF** | 文字审美点评、原图与裁剪版本的视觉比较 |
| **Q-Insight Q5_K_M** | 按需技术画质诊断 |
| **FrameLite + Qwen3.5-0.8B 基座** | 给出裁剪框候选，由程序生成裁剪预览 |

模型权重按需获取。配套文件、上游链接与本地目录说明见 [模型下载说明](runtime/models/模型下载说明.md)。本地 GGUF 文字点评需在设置中指定支持多模态的 `llama-server`。

```powershell
# 查看可下载的模型清单
.\.venv\Scripts\python.exe tools/download_models.py --list

# 下载快速评分预设权重
.\.venv\Scripts\python.exe tools/download_models.py --preset quick
```

## Agent 对话与视觉复核

项目内置两份标准 **Agent Skills**，可在「模型与设置」中一键同步到本机宿主，或直接让 Agent 读取：

| Skill | 用途 | 对话示例 |
| --- | --- | --- |
| **[`frame-review-control`](skills/frame-review-control/SKILL.md)** | 流程控制：对指定照片运行单个节点、查进度与导出报告 | 「只给这批跑画质分，按分数排序并出报告」 |
| **[`frame-review-final`](skills/frame-review-final/SKILL.md)** | 最终视觉复核：打开实际版本图片，先独立盲看封存观察，再核对已有评分并回写逐图结论 | 「帮我看这三张，核对评分并告诉我更适合保留哪张」 |

> [!NOTE]
> **本地隐私与数据边界**：工作台默认仅监听本机回环地址（`127.0.0.1`），评审数据保存在本地，写入权限受项目会话凭据保护。若你将图片或上下文交给外部 Agent，对应数据会随该宿主的工作方式发送至其所使用的模型服务。

复核字段规范、证据范围与跨项目历史隔离规则见 [最终视觉复核协议](最终视觉复核协议.md)。

## 开发

后端基于 **FastAPI + SQLite + 独立 Python Worker**，前端基于 **React + TypeScript + Vite**。从源码搭建时，先按 [部署指南](INSTALL_FOR_AGENT.md) 安装依赖：

**构建前端并启动服务**

```powershell
Set-Location frontend
npm.cmd ci
npm.cmd run build
Set-Location ..
.\.venv\Scripts\python.exe -m backend.app.cli serve
```

**运行测试与接口检查**

```powershell
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/nodes
```

架构设计与本地数据边界详见 [开发方案](图片评审系统开发方案.md)。

## 许可证

- Frame Review 原创代码、文档与 Skills 采用 [Apache-2.0](LICENSE) 许可证。
- 项目附带的 FrameLite 推理代码适用其上游 [许可证](third_party/framelite/LICENSE) 与 [声明](third_party/framelite/NOTICE)，上游信息见 [来源记录](third_party/framelite/SOURCE.json)。
- 本地模型权重按需向上游获取并适用各自许可条款，详见 [模型下载说明](runtime/models/模型下载说明.md)。
