# 本地 API 与节点

所有命令在项目根目录运行，Windows Python为 `.venv/Scripts/python.exe`。写JSON文件用UTF-8（PowerShell `Set-Content -Encoding utf8` 或文件工具），不要用字符串拼接把文件名/评语插入shell代码。

```powershell
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/health
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/nodes
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/models
.\.venv\Scripts\python.exe -m backend.app.cli request POST /api/plans/validate --body-file outputs/agent-task/plan.json
.\.venv\Scripts\python.exe -m backend.app.cli request POST /api/jobs --body-file outputs/agent-task/plan.json
.\.venv\Scripts\python.exe -m backend.app.cli request GET /api/jobs/JOB_ID
```

CLI自动处理本机令牌。直接HTTP写请求时先GET `/api/session`，将token放`X-Review-Token`，不打印令牌；固定回环地址`http://127.0.0.1:8765`，关闭环境代理（httpx `trust_env=False`）。不要向其他主机发送令牌、图片或结果。服务启动：`.venv/Scripts/python.exe -m backend.app.cli serve`。默认端口8765，CLI可用`--port`覆盖。

## 图片范围

任务进度：GET `/api/jobs/{id}/progress`返回简短状态（phase_label、node_label、completed/total、当前image_name、elapsed_seconds、节点数、overall_percent、最近回报时间）。普通任务表示按节点/图片计的进度；外部复核表示已保存逐图视觉结论比例。加载和单张推理时计数可不变，不据此重复提交。网页约每2.5–3.5秒刷新，任务详情也自动刷新。

页面最终复核交接：POST `/api/review-requests`正文可含batch_id、image_ids、note，返回id、instructions；GET `/api/review-requests?batch_id=...`列请求，GET单个请求详情。指定batch_id时图片必须属于该批次，省略image_ids则使用该批实际版本；需先完成该批本地节点。未指定批次时必须明确图片ID，建立仅看图新批次，不读全库历史分数。claim/progress/results/finish协议见兄弟final Skill参考。waiting状态awaiting_agent，接单后reviewing，本地worker不执行外部请求；可用jobs/cancel取消。网页端支持GET `/api/agents/detect`检测本机已安装Agent（Codex/Claude/Gemini/DSH等），并可在用户主动点击后通过POST `/api/review-requests/{id}/dispatch`（`{"agent_id":"codex","launch_mode":"terminal|background"}`）派发，同时保留手动复制指令作为备用。

- `POST /api/import/directory`：`{"path":"用户指定的真实绝对路径","recursive":true}`，返回 `asset_ids`、imported、skipped。recursive按用户范围选择，不自动扩大到父目录。
- `POST /api/import/upload`：multipart字段 `files`，可上传真实附件（截图）。CLI只接JSON，multipart用httpx Client直接POST，文件句柄二进制打开；无需再复制到指定照片文件夹。
- `GET /api/assets?q=...&view=source&limit=50&offset=0`、`/api/assets/ids`：按名称查找与分页，人工核对path；query需URL编码。`view`为source/prepared/references/all。排序`sort`支持按明确模型维度排序：`qrealign_desc|qrealign_asc`、`ap_desc|ap_asc`、`quality_desc|quality_asc`（及兼容旧值），范围筛选`score_kind`支持`qrealign|aesthetic_predictor|quality`，避免混排不同审美模型。每项含`model_scores`明确列出各模型最新分。`originals=false`用于查看所有版本，避免只取原图。
- `GET /api/assets/{id}`：该实际版本的路径、SHA、parent_id、preparation、`versions`（同源原图/标准化副本/裁剪候选列表）、评分、crops。
- `GET /api/assets/{id}/view?max_edge=1024`：该实际版本的等比例RGB预览，服务端缩小后传输，避免先下载完整大图。max_edge可用224–2048；默认省略时仍是完整RGB PNG。响应X-Review-Source-Width/Height为解码后的原尺寸；预览尺寸以PNG实际尺寸为准。可查看TIFF；需选择正确ID，不能把预览当原尺寸检查。
- `GET /api/assets/{id}/region?x=...&y=...&width=...&height=...`：完整RGB像素坐标的1:1局部，宽高1–2048，不缩放、不改照片、不新增裁剪候选或评分。超界报错；坐标按EXIF校正后的完整版本。用于细节核查，不能替代全图构图预览。
- POST `/api/review-requests`可选preview_mode=quick/standard/detail，默认standard（1536），分别对应1024/1536/2048；adaptive_details默认true，允许Agent按需追加高清或原尺寸局部，不强制每张都追加。策略随请求保存，旧请求缺失该字段时维持旧1024档，不改旧结论。
- `PATCH /api/assets/{id}`：用户明确要求时更新 `selected` 等人工标记；建议本身不触发PATCH。

## 节点与模型

下表是当前接口示例。执行时先读取GET `/api/nodes`与GET `/api/models`，核对能力、实际路由、模式和文件状态；名称或权重目录变化不等于程序已支持新模型。已有节点type可由后端适配器维护稳定接口，模型专属params仅使用程序实际支持的项，不照抄其他家族的尺寸、量化或提示词参数。升级模型需要开发适配时明确报告，不通过修改Skill里的表格冒充完成。

### 硬件检测与本机配置

- GET `/api/setup-advice`：只读建议，含recommended_mode、reason、hardware、ready_models、cpu_candidates、model_capabilities（ready_to_test与available_in_current_mode）、model_blockers、configuration_scope与limitations。没有自动配置副作用；不代表模型加载通过。选择模式仍用PATCH /api/settings的usage_mode；本机实测沿用hardware/configure。

- GET `/api/hardware`：硬件、检测时可用显存、profiles（valid是否适用当前环境）、last_results、effective_profiles。
- POST `/api/hardware/configure`：正文如 `{"models":["qwen"],"preference":"stable"}`；返回job_id字段名为id，按普通GET /api/jobs/{id}查询。models可选topiq_nr/qrealign（Mini）/framelite/qwen/qinsight，preference为stable或speed。仅local模式，队列必须空闲；不下载缺失模型。测试时禁止提交其他评测或更改设置，可通过任务cancel停止。
- 默认稳定模式预留1024 MiB，速度模式512 MiB，内存错误最多3次短测；不支持等非内存错误不盲重试。使用1536×1152合成图，文字最多128 token，不生成照片分数。成功项写runtime/hardware-profiles.json并启用hardware_auto_enabled，失败项不覆盖之前的成功记录。
- PATCH `/api/settings` 的hardware_auto_enabled可切回手动或采用仍有效的自动配置。GET/settings中的effective_device、effective_gguf_profiles为只读，不原样回传PATCH。手动层数/配置仍保留。
- backend自动分配实际层数，保存的是经过短测的策略及显存余量，不假造具体上GPU层数。临时退让写入结果provenance.temporary_memory_fallback；不改变持久配置。显存快照不等于峰值监控，短测通过也不是所有负载都通过。

| 意图 | type | 图片输入/特殊输入 | 输出 |
|---|---|---|---|
| 画质总分 | technical_quality | images | assessments |
| Q-ReAlign审美总分 | aesthetic_score | images；params.size=mini/lite/pro | assessments |
| AP V2.5审美总分 | aesthetic_predictor_score | images；不接受size | assessments |
| AP V2.5候选复评 | crop_predictor_recheck | images；可选compare_original=true，原图基线也用AP | assessments |
| 本地文字点评（当前Qwen） | detailed_aesthetics | images | assessments |
| 技术诊断（当前Q-Insight） | detailed_quality | images | assessments |
| 裁剪建议框（当前FrameLite） | crop_proposal | images | boxes |
| 生成裁剪预览 | crop_preview | images、boxes | renditions（图片ID） |
| 候选审美评分 | crop_aesthetic_recheck | images；size；可选compare_original=true | assessments |
| 候选画质评分 | crop_quality_recheck | images | assessments |
| 原图/实际候选解释 | crop_explanation | images（候选ID，需parent） | assessments |
| 自动整理方向/扫描边框 | auto_prepare_inputs | images | images、manifest |
| 报告 | export_report | images | report |
| 复制图片 | export_crops | images；destination | manifest |

其他输入检查/标准化节点以`GET /api/nodes`为准。不把FrameLite框当作人物检测框。用户指定某模型只运行某模型；可选开关通过“有没有该节点”表达。

## 最小计划

仅FrameLite框，无预览、无评分、无最终LLM：
```json
{"name":"只给裁剪建议框","scope":{"image_ids":["真实图片ID"],"input_policy":"as_selected"},"nodes":[{"id":"box","type":"crop_proposal","inputs":{"images":"input.images"}}]}
```

需要预览再加：
```json
{"id":"preview","type":"crop_preview","inputs":{"images":"input.images","boxes":"box.boxes"}}
```

TOPIQ+Q-ReAlign Mini后导出、不接最终LLM：
```json
{
 "name":"画质与审美评分后导出",
 "scope":{"image_ids":["真实图片ID"],"input_policy":"current"},
 "nodes":[
  {"id":"quality","type":"technical_quality","inputs":{"images":"input.images"}},
  {"id":"aesthetic","type":"aesthetic_score","inputs":{"images":"input.images"},"params":{"size":"mini"}},
  {"id":"report","type":"export_report","inputs":{"images":"input.images"},"after":["quality","aesthetic"],"params":{"location":"project","include_related":true}}
 ]
}
```

原照片目录导出改`location=source`；指定目录用`location=custom,destination=绝对路径`。程序总是新建报告子目录，不覆盖照片。原图/副本/候选需要比较时保留include_related；仅导出指定版本时include_related=false、include_original=false。报告依赖节点只有`after`时，API不会自动等待其他独立任务，必须先查询它们已结束。

裁剪+审美复评：`crop_proposal → crop_preview → crop_aesthetic_recheck`，复评images接`preview.renditions`，不是input.images。用户要原图比较时`compare_original=true`。不需要技术评分就不加TOPIQ。

报告是已有结果快照；没有最终复核时显示未完成/没有记录，不把本地Qwen点评冒充最终复核。保存外部复核之后创建新的export_report任务，不复跑模型。查看 `/api/artifacts?job_id=JOB_ID`，HTML `/api/artifacts/ARTIFACT_ID/report.html`，CSV附属文件同目录。

## 结果、复核与失败处理

- `GET /api/jobs/{id}`：status、asset_ids、outputs、errors、runs。terminal=completed/failed/partial_failed/cancelled，paused需按用户意图继续。
- `POST /api/jobs/{id}/pause|resume|cancel`：恢复会复用已完成节点。先看错误再重试一次；相同错误重复则停止该重试，保留已得结果并报告原因。
- `GET /api/agent/results?job_id=...&offset=0&limit=20`：只含文字摘要，images_included=false；每页最多50条/12000字符，必须按next_offset继续，不能假定请求limit等于返回数量。
- `GET /api/agent/review-schema`、`POST /api/agent/reviews`：最终复核v2。详细操作见兄弟Skill `frame-review-final`，不要在控制Skill里伪造复核数据。
- 所有“真实图片ID／JOB_ID”等示例符号必须替换为API返回的值，不可直接提交示例。

## 三种使用方式

`GET /api/usage-modes` 返回local/cpu/external的标签、默认预设和允许的模型；`GET /api/settings` 的usage_mode为当前方式，device为保留的本地配置，effective_device为实际推理设备。只切换模式用 `PATCH /api/settings {"usage_mode":"cpu"}` 或external/local；不要把GET返回的只读effective_device原样PATCH。等待/运行中的任务要先处理，模式切换会被拒绝，避免改变排队任务的含义。

- local：沿用原device，所有当前本地节点可选；不保证老显卡或CPU速度。
- cpu：实际CPU，默认quality；允许TOPIQ、Q-ReAlign Mini、FrameLite，不允许Qwen、Q-Insight、Lite/Pro。可用非模型节点。任务依赖仍按原规则连接。
- external：不允许任何本地模型，包括FrameLite、TOPIQ；导入、手动框+crop_preview、预览、保存v2复核、报告/复制导出可用。报告前不需要本地权重。此模式本身不会替外部Agent调用云端API。

后端会在预设、校验、提交、恢复与实际加载时检查模式。外部Agent的宿主需本地shell/HTTP权限；视觉复核还需图像能力。DSH/Harness的Skill自动发现按宿主配置，不能声称已经逐个宿主实测。程序不依赖OMP才能工作。

普通电脑仅使用external时可以用requirements-core.txt安装基础依赖，不需要CUDA、PyTorch或本地权重；当前环境不用卸载原依赖。图像解码、TIFF和大量图片仍会占CPU/内存，不承诺任意硬件都流畅。

## 批次：必须保持同一轮结果隔离

- `POST /api/batches {"name":"CICF · 第一轮"}` 创建空批次，返回id。也可首个POST/jobs不带batch_id自动创建，返回batch_id。
- 后续POST/jobs计划顶层加 `"batch_id":"真实batch_ID"`，包括最终复核后的report-only任务。批次名称来自创建时name，不被后续“导出报告”任务改名。
- `GET /api/batches?offset=0&limit=50` 分页；`GET /api/batches/{id}` 返回批次内任务、实际图片ID、准确评分关联、已保存最终复核和报告。以真实ID定位，不凭同名照片猜批次。
- `GET /api/jobs/{id}` 和agent/results带batch_id。评分记录的原计算时间与本批次使用时间可能不同（缓存复用）；不能把原计算日期早判作串批次。
- 报告include_related只扩展本批次实际涉及的版本，不展开全历史候选。新建report-only批次不会继承其他批次评分。旧未隔离HTML仅追溯，按原处理任务的批次重新导出可获得隔离报告；历史任务无明确关联时不自动合并。
- 删除预览：POST `/api/batches/delete-preview {"batch_ids":["真实batch_ID"]}`。删除：POST `/api/batches/remove {"batch_ids":["真实batch_ID"],"delete_reports":false}`。支持1–100个ID；true仅用于用户明确要求删除已登记本地报告。
- records-only是批次软移除：从批次、任务和导出页面隐藏，文件保留。true会删除可安全确认归属的报告目录，不删原照片、评测副本/裁剪图、模型或共享评分缓存。未登记的手动复制报告不自动找出/删除。错误返回errors，批次仍保留；共享目录/未知文件会被拦截，不擅自强制删除。

注意：上面的旧最小JSON示例没有batch_id，仅适合新建独立批次；跨多个请求组成同一流程时须补顶层batch_id。最终报告尤其不能漏掉它。

批次详情可能包含较多完整评语。Agent将完整响应存本地文件，只回显批次ID/名称、任务ID和当前小包的图片ID；不要一次把整个详情JSON塞进上下文。图像与模型摘要继续按任务分页读取。批次页面链接可用 `http://127.0.0.1:8765/?batch_id=真实batch_ID`。

## 结果缓存、内容关联与人工记录

模型节点顶层cache_policy=reuse（默认）或refresh。refresh只对该节点输入的图片重新推理，生成新assessment，保留旧记录；同任务恢复可复用它自己已完成的结果。后续默认使用该图相同计算配置下最近有效结果。不得靠改params中的无关字段、删除缓存或关闭模型保温模拟重算。FrameLite重算框独立保存，不自动采纳。

GET `/api/assets/{id}/content`返回sha256内容标识、关联的独立图片ID及登记位置；路径exists只是存在性，实际读取再核对哈希。原路径丢失才尝试已登记的同字节副本，内容变更仍报错。此关联不合并标签、父子关系或批次，也不识别重压缩后的“视觉同图”。

GET `/api/reviewers`枚举结构化署名。人工核查POST `/api/human-reviews`含image_id、可选batch_id、saw_images=true、reviewer_name（默认本机用户）、observation、evidence_scope，以及可选verdict/confidence/needs_review/review_purpose=review或spot_check。可选reviewer_id须为human:前缀；仅用户明确提供自己已看图的意见时使用，不将Agent看图冒充人工。无需账号，但身份性质是local_self_reported，不是认证签字。接口创建独立记录并保留批次，不改变selected。

Agent结果由其提交接口写reviewer_type=agent及host_self_reported，不允许自称human；历史缺字段为unknown，不从source名称猜测。批次详情review_coverage给出去重图片版本数、人工/Agent/未知来源覆盖及人工抽查数量，类别可重叠，不推断随机抽样质量保证。

新最终复核请求默认blind_review=true，第一步读取/brief及visual包；先保存observations，再/context解锁结果，具体协议见final Skill参考。旧请求缺该字段时非隔离。普通本地API/文件访问没有安全隔离，Agent必须声明prior_exposure，不能把已经接触评价的对话说成盲评。

预设 POST `/api/plans/preset` 支持 `aesthetic_models: ["qrealign", "aesthetic_predictor"]`（可单选或双模型同时启用；兼容旧单值 `aesthetic_model`）及 `size: "mini"|"lite"|"pro"`，只影响both/aesthetic/crop_score等含审美评分的预设。`GET /api/models` 在 `qrealign` 条目中返回 `available_sizes` 反映本机 mini/lite/pro 实际权重安装状态。`GET/PATCH /api/settings` 支持 `default_quick_aesthetic_models` 与 `default_quick_qrealign_size` 保存一键「快速评分」默认偏好。`PATCH /api/batches/{id}` 支持重命名批次，`GET /api/batches/{id}` 每项含 `selected` 与按模型拆分的 `model_scores`。AP raw_score为原始分，score为乘10的显示分；两个模型缓存和评分身份独立，绝不混排或平均。正式运行前查模型文件状态，不自行下载。硬件配置models允许aesthetic_predictor。
