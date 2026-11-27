# 读取、看图、保存

复核所引用的assessment_id应指向本请求冻结范围中的真实结果。模型身份和可获得的版本/量化信息以该记录的provenance为准；API摘要可能省略来源字段，需要时读取带job_id的完整记录。字段缺失写未知，不根据当前权重文件或名称反推历史配置。更换模型后，未验证可比的数值分别解释，保留旧结果，不改写为新模型产物。

## 页面复核请求的接口

由外部视觉 Agent 执行。网页端支持 `GET /api/agents/detect` 检测本机已安装 Agent，并允许用户主动点击 `POST /api/review-requests/{id}/dispatch` 一键派发到终端/后台，或手动复制指令交接（绝不在未经用户点击时自动启动 Agent）。下列写请求仍需 `X-Review-Token`；CLI `request` 会自动附带本机会话令牌。

1. GET `/api/review-requests/{id}/brief`取得中性images清单、任务要求、preview_policy和blind_review，不提供分数、原始文件名、评语或既有复核。用GET `/api/jobs/{id}/progress`读精简状态。新请求默认隔离；独立阶段不要改用完整请求、批次详情或本地历史文件读取评价。
2. POST `/api/review-requests/{id}/claim`，正文含agent（实际宿主/模型名称）、可选reviewer_id及prior_exposure=none/already_seen/unknown。none仅用于当前上下文实际未接触该批前置评价；未知就写unknown。返回claim_token仅保存本地，后续作为正文中的claim_token，不贴到对话；不要把普通会话令牌误当接单凭据。其他Agent已接单则停止，不擅自reset。
3. POST `/api/review-requests/{id}/progress`，正文含claim_token、phase（viewing/writing/saving）、可选当前image_id、viewed_image_ids（本次已实际打开的ID列表）、简短message。看图前可只报阶段；下载不代表已看图。每个小包和明显阶段变化时回传，无需每个token回传。
4. 新隔离请求先POST `/api/review-requests/{id}/observations`，正文含claim_token与1–8个items（每包12000字符内），每项为image_id、saw_images=true、evidence_scope、独立observation、evidence=[{region,observation}]及可选uncertainty。实际打开图片后才能提交；返回的observation_id需要保存。首轮记录不可覆盖。GET `/api/review-requests/{id}/observations`读本次claim记录，GET `/api/observations/{observation_id}`追溯指定旧记录。
5. POST `/api/review-requests/{id}/context`，正文含claim_token和1–8个image_ids，逐图解锁冻结的assessments并返回封存观察。未封存的图片不能解锁；解锁事件记录时间。解锁后GET `/api/agent/results?job_id={id}`及带job_id的assets详情才显示相应范围，仍不能混入全历史。以下工具--stage context会完成这一步并保存结果文件。
6. POST `/api/review-requests/{id}/results`，正文 `{"claim_token":"本地读取的凭据","review":{完整visual-review-v2}}`。review.job_id必须为本请求ID，每包最多12000字符；image_ids只含该包范围。逐图已看项必须给可核对的observation与evidence_scope，未看项必须pending并needs_review=true。隔离请求的已看项需引用independent_observation_id；有前置评测时还需解锁并提交claim_checks，引用本图真实assessment_id及claim/status/region/evidence。status为supported/unsupported/contradicted/uncertain/subjective。conflicts不可空；最终observation与首轮不同需revision_reason。无冲突可直说，不要求反驳比例。此类请求不能走旧的POST /api/agent/reviews绕过接单凭据。
7. POST `/api/review-requests/{id}/finish`，正文含claim_token。仅所有请求版本都有已保存逐图看图声明时completed；其余partial_failed，不冒称完成。再按原batch_id创建report-only任务导出快照，页面结果保存后即可看见，不必等报告完成。

用户在页面取消或重新交接会使旧凭据失效；遇到拒绝就停止原请求写入。reset保留已保存结论，新接单者优先处理remaining_image_ids。新建仅看图批次不借用其他批次评分；如需核对已有模型结果，必须指定其batch_id。上述自报看图不是服务器视觉认证。

CLI 与 API 基础见 [本地接口参考](../../frame-review-control/references/local-api.md)。如果宿主只安装了本 Skill，从当前 Frame Review 项目根目录读取 `skills/frame-review-control/references/local-api.md` 即可。

## 获取少量可核对的实际预览

1. 隔离请求先GET `/api/review-requests/{job_id}/brief`确认中性版本清单。普通非隔离旧任务可读取/agent/results摘要，但这会暴露前置信息，不再声称独立盲评。摘要的text_excerpt最多600字符，可能截断；正式核对重要分歧读取完整记录。
2. 在项目目录使用只读看图包工具：

```powershell
.\.venv\Scripts\python.exe tools/agent_review_bundle.py --job REAL_JOB_ID --ids REAL_IMAGE_ID_1 REAL_IMAGE_ID_2 --out outputs/agent-review/batch-01
```

`--out`必须是outputs下不存在的新目录；每包1–8个不同实际版本ID。工具检查服务root和任务范围。新请求默认--stage visual：仅中性ID、图片、尺寸和哈希，不输出评语文件、分数、原始路径或文件名；manifest.phase为independent_viewing。默认读取请求preview_policy：quick=1024、standard=1536、detail=2048；普通任务默认1536。`--preset quick|standard|detail`或`--max-edge`可显式指定，不能同时用；不能降低请求既定尺寸，关闭细节追加的请求也不能擅自升级。工具通过 `/api/assets/{id}/view?max_edge=...` 让服务先等比例缩小再传输，小源图不放大。manifest的view_size是完整RGB尺寸，preview_size是实际保存的整图预览尺寸，另有请求策略、哈希与数据库SHA（只代表字节内容标识，不等于同商品或同用途）；这些都不证明宿主内部没有再次缩小。所有saw_images默认false，下载不代表看图。

按需追加原尺寸局部的示例（真实ID和坐标需根据整图确定）：

```powershell
.\.venv\Scripts\python.exe tools/agent_review_bundle.py --job REAL_JOB_ID --ids REAL_IMAGE_ID_1 --out outputs/agent-review/detail-01 --region REAL_IMAGE_ID_1:1400,700,400,350
```

该包同时保留整图和局部；--region可重复，每包最多8个局部，宽高1–2048。坐标x/y/width/height基于完整解码RGB（EXIF方向已处理），不是缩略图坐标。局部来自GET `/api/assets/{id}/region?x=...&y=...&width=...&height=...`，严格返回1:1像素，不缩放，不写Asset/Crop或评分。超界报错，不静默截断。manifest每个item.regions记录原图位置、尺寸、pixel_scale=1、文件路径和哈希。需要实际打开局部后才能在evidence_scope说明已核查；不能只打开整图就声称看过局部。

3. 必须用当前Harness的视觉工具打开manifest中每个 `preview_path`，在对话上下文收到图像后再填写该item的saw_images。只读文件路径/图像哈希/下载成功都不够。
4. 在请求允许追加时按需用2048整图或上述1:1局部核查疑点；不默认下载整张五千像素大图。只有用户明确需要全尺寸时才省略max_edge获取完整RGB。不能把整图预览或放大的预览说成逐像素原图检查。用户指定附件先导入真实ID；没有任务时可创建仅看图请求承载所选版本。

封存当前小包独立观察后，读取前置意见的命令：

```powershell
.\.venv\Scripts\python.exe tools/agent_review_bundle.py --job REAL_JOB_ID --ids REAL_IMAGE_ID_1 REAL_IMAGE_ID_2 --out outputs/agent-review/context-01 --stage context --claim-file outputs/agent-review/claim-response.json
```

凭据文件为接单响应JSON，包含claim_token，只保存在本地。context阶段通过本机写接口记录解锁，输出manifest.json中的完整冻结评测与首轮记录，不重复下载整图，也不推理或自动标记看图。不要把令牌写到命令行或对话。

工具不会改旋转方向或裁剪，图像方向仅沿用服务对该实际版本的解码。框、源图尺寸、image_id与原图关系从API读取，不能凭文件名推断。

## v2输出示例

实时结构：`GET /api/agent/review-schema`。将下例替换为实际任务、图号和你真正核查的内容，存到 `outputs/agent-review/batch-01/review.json`：

```json
{
 "schema_version":"visual-review-v2",
 "job_id":"真实任务ID",
 "source":"当前评审Agent或模型的真实名称/已知版本",
 "image_ids":["真实图片ID"],
 "saw_images":true,
 "evidence_scope":"实际看过的版本与预览尺寸，未做原尺寸像素检查",
 "summary":"本批主要发现、未决项与总体取舍",
 "recommendation":"整体建议，不自动修改人工选择",
 "items":[{
  "image_id":"真实图片ID",
  "saw_images":true,
  "independent_observation_id":"真实封存观察ID",
  "revision_reason":"若改变首轮观察则说明新证据和理由，否则留空",
  "evidence_scope":"实际打开的整图尺寸与区域",
  "origin":"image_confirmed",
  "observation":"本次可从图像核对的观察",
  "score_review":"指出哪个模型/评分记录的依据是否充分，引用assessment_id便于追溯",
  "conflicts":"模型间或同一模型内部的分歧；没有确认分歧则明确说明",
  "claim_checks":[{"assessment_id":"本图冻结范围内的真实评测ID","claim":"前置模型的具体主张","status":"uncertain","region":"具体区域或元素","evidence":"本次可见证据及无法确认的部分"}],
  "recommendation":"基于上述事实的选片取舍",
  "verdict":"compare",
  "confidence":"medium",
  "needs_review":true
 }]
}
```

`origin=image_confirmed/model_reported/inference`；`verdict=keep/compare/pending/skip`；`confidence=high/medium/low/unknown`。置信度为主观把握，不是统计准确率。未看图必须用false、非image_confirmed、pending，并将needs_review设true。

源模型原话与本次观察可写在同一字段不同段落，但必须明确区分；不得假造assessment_id、图像来源或模型版本。每个batch的items内image_id唯一，不在本批/任务中的ID会被拒绝。不要把raw数据包嵌到content字段提交，否则会走历史兼容显示路径。

本地校验（不写数据库）：在项目Python中读取JSON，调用 `backend.app.final_reviews.validate_review(payload)`；同时确认 `len(json.dumps(payload,ensure_ascii=False))<=12000`。通过后：

```powershell
.\.venv\Scripts\python.exe -m backend.app.cli request POST /api/agent/reviews --body-file outputs/agent-review/batch-01/review.json
```

保留返回review_id，失败时先核对格式/范围，不改`saw_images`为true来绕过验证。网络超时若不确定是否保存成功，不盲目重复提交，先查报告/数据库只读确认或说明不确定。

## 保存后报告

新建report-only计划，顶层batch_id使用本次正式评审批次ID（从原任务或/batches取得），scope使用该批次的真实ID、input_policy=as_selected，节点只有export_report，include_related按用户要求。报告会收集所选版本相关已保存的结论：逐图行仅精确关联实际image_id；批次意见只列一次；没评过的图保持未评；原始JSON折叠。`final-reviews.csv/json`与HTML随包导出。重复导出不会重跑模型。

## 正式批次与视觉小包

正式批次由程序batch_id标识，视觉上下文小包只是一次少量图片复核，不要为每个小包创建新的正式批次。先查 `/api/batches/{batch_id}`，使用该批次内任务ID保存v2复核；API会核对图片在该正式批次的实际范围。看图包工具按指定job_id下载，跨多个任务时分别选择包含目标版本的任务取包，manifest也记录batch_id。

同批次后续report-only任务示例额外字段：`{"batch_id":"真实batch_ID","scope":...,"nodes":[报告节点]}`。漏掉batch_id会新建空的独立报告批次，没有此前评分；不要改成读取全图库历史来补。历史报告显示未隔离时仅追溯，不将其中其他任务的文字当成当前批次已验证事实。

删除批次只在用户明确要求时调用控制Skill的删除预览/移除API。不得在完成复核后自动清理批次、报告或源图。
