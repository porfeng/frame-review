# Frame Review · 本地图片评审工作台

简体中文 · [English](README.en.md)

面向摄影选片和批量图像审查。导入一批照片，结合画质分与审美分选片，把拿不准的几张交给视觉 Agent 复核，最后导出精选照片和带来源的报告。

- **选片**：按模型独立排序、筛选分数，并排对比照片，用星标保留要导出的版本。
- **按需评审**：分别运行画质评分、审美评分、文字点评、裁剪或外部复核。
- **留存结果**：原图只读。原图、标准化副本与裁剪候选各自保留对应的评分和意见。
- **低配置也能用**：只需导入、手动选片、裁剪和导出时，选择外部 Agent / 纯手动模式即可，无需 GPU、模型权重或 PyTorch。

## 界面演示

![选片工作台，展示三张照片、独立模型分数和复核建议](docs/screenshots/workspace.png)

同一批照片里可以按模型排序、查看 Agent 的建议，并用星标保留要导出的版本。

| 并排对比 | Agent 看图复核 | 精选与报告导出 |
| --- | --- | --- |
| [![并排比较两张照片和各模型分数](docs/screenshots/compare.png)](docs/screenshots/compare.png) | [![大图旁分别显示两位 Agent 的复核意见](docs/screenshots/visual-review.png)](docs/screenshots/visual-review.png) | [![导出两张精选照片与整批评分报告](docs/screenshots/export.png)](docs/screenshots/export.png) |

演示照片经授权用于截图展示。

## Windows 快速开始

1. 安装 Python 3.12。若从源码安装且没有 `frontend/dist/index.html`，还需 Node.js 20+ 和 npm。使用带预构建前端的 Windows 发布包时，可跳过 Node.js。
2. 在项目目录双击 **`一键安装.bat`**。只想先试用选片和报告，选「外部 Agent / 纯手动模式」；需要本地评分时再选本地档位并按需下载权重。
3. 双击 **`启动评审.bat`**，保持窗口运行，然后在浏览器打开 [本地工作台](http://127.0.0.1:8765)。

使用 Agent 安装时，把 [部署指南](INSTALL_FOR_AGENT.md) 交给宿主，它可以检查 Python、显卡和模型就绪状态，并按你选的模式配置项目环境。

## 从导入到导出

1. **导入照片。** 支持 JPG/JPEG、静态 PNG、普通单页 TIFF。底片扫描可先检查方向和边框。RAW/DNG 暂未接入。
2. **按模型评分。** 快速评分可使用 TOPIQ 画质和 Q-ReAlign Mini 审美；也可按需加入 AP V2.5。不同模型的分数独立显示、筛选和排序。
3. **看图选片。** 点图放大或并排对比。勾选决定下一步处理哪些实际图片版本，星标决定导出哪些版本。裁剪先生成候选，由你决定是否采用。
4. **按需复核。** 本地 Qwen 可以写审美点评；外部视觉 Agent 可以核对已有评分和意见。Agent 的建议与人工核查、星标分别记录。
5. **导出。** 在项目页选择复制保留照片、生成评分报告，或两项一起导出。报告按实际版本与模型列出结果，未评分项留空。离线报告包含 HTML、CSV 和 JSON；更新点评后可重新导出快照。

## 使用方式与模型

| 方式 | 适合的用途 |
| --- | --- |
| 外部 Agent / 纯手动（external） | 无需本地权重即可导入、选片、手动裁剪和导出。看图复核需要能打开图片并调用本机接口的 Agent。 |
| CPU 精简（cpu） | 可用支持 CPU 的本地节点，例如 TOPIQ 画质。其他节点以程序的就绪提示为准。 |
| 本地模型（local） | 在「模型与设置」中按机器配置选择评分、文字点评和裁剪节点。 |

| 模型 | 职责 |
| --- | --- |
| TOPIQ-NR KonIQ | 技术画质分 |
| Q-ReAlign Mini 0.8B | 整体审美参考分，Lite/Pro 在文件就绪后可选 |
| Aesthetic Predictor V2.5 | 整体审美参考分，页面将原始分数乘以 10 显示 |
| Qwen3.5-4B GGUF | 文字审美点评、原图与裁剪的视觉比较 |
| Q-Insight Q5_K_M | 按需技术画质诊断 |
| FrameLite + Qwen3.5-0.8B 基座 | 提出裁剪框，由程序生成预览 |

模型权重按需获取。配套文件、下载链接和本地目录见 [模型下载说明](runtime/models/模型下载说明.md)。本地 GGUF 点评还需在设置中指定支持多模态的 `llama-server`。

```powershell
.\.venv\Scripts\python.exe tools/download_models.py --list
.\.venv\Scripts\python.exe tools/download_models.py --preset quick
```

## Agent 对话与复核

- [流程控制](skills/frame-review-control/SKILL.md)支持按照片运行单个节点、查询进度和导出。例如「只给这批跑画质分，按分数排序并出报告」。
- [最终视觉复核](skills/frame-review-final/SKILL.md)支持打开对应版本的图片、先独立观察再核对已有评分，把逐图结论写回同一个项目。例如「帮我看这三张，核对评分并告诉我更适合保留哪张」。
- 网页可创建交接任务并复制指令给有视觉能力的 Agent。支持的本机宿主可按需派发；本地写入权限由本项目的会话凭据控制。只有文字能力的宿主可以整理记录，视觉复核需要真实看图。
- 工作台服务监听本机回环地址。本地评审记录保存在电脑上。交给外部 Agent 的图片或资料可能随该宿主的处理方式传给它使用的服务。

最终复核字段、证据范围和历史结果隔离见 [最终视觉复核协议](最终视觉复核协议.md)。

## 开发

后端为 FastAPI、SQLite 与独立 Python worker，前端为 React、TypeScript 和 Vite。从源码安装时，先按 [部署指南](INSTALL_FOR_AGENT.md) 安装依赖，再构建和启动：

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

实现细节及本地数据边界见 [开发方案](图片评审系统开发方案.md)。

## 许可证

Frame Review 的原创代码、文档和 Skills 采用 [Apache-2.0](LICENSE)。

随项目附带的 FrameLite 推理代码适用其上游 [许可证](third_party/framelite/LICENSE) 和 [声明](third_party/framelite/NOTICE)，并附有 [来源记录](third_party/framelite/SOURCE.json)。模型权重按需向上游获取，适用各自的许可条款。[模型来源](runtime/models/模型下载说明.md)
