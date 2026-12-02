# SPEC bổ sung: Engine tự triển khai ý tưởng và tự cải thiện

| Mục | Giá trị |
|---|---|
| Mã yêu cầu | **FR-120..127** (Mục tiêu và Planner) · **FR-130..139** (Vòng lặp tự chạy) · **FR-140..145** (Tự cải thiện mềm) · **FR-150..157** (Tự cải thiện cứng) · **FR-160..164** (An toàn và chi phí) · AC-72..AC-95 |
| Giai đoạn đề xuất | **P11** (Mục tiêu, Planner) · **P12** (Vòng lặp tự chạy) · **P13** (Tự cải thiện mềm) · **P14** (Tự cải thiện cứng) |
| Ngày | 2026-12-01 |
| Trạng thái | 🚧 **P11 bản 1 đã triển khai** (2026-12-01): Mục tiêu, Planner, duyệt kế hoạch, trang Mục tiêu; kèm view Tiến trình (Gantt) của trang Công việc. Chi tiết và chỗ khác thiết kế: mục 11. P12–P14 vẫn là đề xuất. Câu hỏi mục 9 dùng đề xuất mặc định |
| Nguồn | Ý tưởng của chủ dự án (01-12): "Người dùng đưa ý tưởng, AI tự tạo task tự triển khai. Engine còn có thể tự cải thiện chính nó" |
| Liên quan | [SPEC.md](SPEC.md) FR-08 (phụ thuộc), FR-29..33 (Review), FR-47 (mức quyền), FR-49 (phạm vi ghi), FR-62/63 (cách giao output), FR-70..76 (model), FR-80..83 (budget); [SPEC-IMPORT.md](SPEC-IMPORT.md) I1–I7; [SPEC-PLAN-HANDOFF.md](SPEC-PLAN-HANDOFF.md) FR-100..106; [SPEC-MULTI-AGENT.md](SPEC-MULTI-AGENT.md); [ENVIRONMENTS.md](ENVIRONMENTS.md) (UAT) |
| Sau khi duyệt | Gộp vào [SPEC.md](SPEC.md), lập task P11-xx..P14-xx trong [PLAN.md](PLAN.md) và [backlog.json](backlog.json) |

---

## 0. Bối cảnh

Task Board hiện là **bàn giao việc**: người dùng tự chia việc thành task, tự sắp thứ tự, tự duyệt từng kết quả. Phần "chạy" đã khá đầy đủ, gồm phụ thuộc giữa task, worktree, chọn model, nâng model khi lỗi, budget, đa agent, duyệt quyền qua Telegram và môi trường UAT. Phần "nghĩ" thì vẫn hoàn toàn do người làm.

Spec này nâng Task Board thành **engine**:
1. Người dùng đưa **một ý tưởng**. Engine tự lập kế hoạch thành cây task, tự chạy, tự kiểm chứng và tự lập lại kế hoạch khi còn thiếu. Người dùng chỉ duyệt ở các điểm đã chọn.
2. Engine **tự cải thiện** từ lịch sử chạy. Tầng mềm chỉnh template, rule, model và prompt của chính engine. Tầng cứng sửa code của engine, đi qua canary UAT, và người merge.

### 0.1 Hệ thống hiện có dùng lại được

| Engine cần | Đã có | Ghi chú |
|---|---|---|
| Kiểm tra một danh sách task trước khi tạo | `taskImport.ts`, quy tắc I1–I7 | Planner xuất đúng định dạng import nên không cần bộ kiểm tra mới |
| Thứ tự, chờ nhau | `task_deps`, `BLOCKED_BY` (FR-08) | |
| Lượt chỉ đọc để phân tích | `planMode = only` (FR-100) | Planner, Reviewer, Evaluator, Retro đều là lượt chỉ đọc |
| Chạy song song an toàn | Nhánh git riêng (FR-62/63), chặn cứng phạm vi ghi (FR-49) | |
| Model và nâng model | `modelPicker.ts`, `escalation.ts` | |
| Chi phí | Budget project, `--max-budget-usd` theo run | Thiếu budget theo Mục tiêu |
| Kiểm chứng | `testRunner.ts`, `testCommand.ts` | Hiện chỉ bấm tay ở Review |
| Agent thứ hai | Codex, Antigravity, failover | Chưa dùng để review chéo |
| Học từ lịch sử | Lớp 2 modelPicker, `ruleSuggestions.ts` | Mới học model và quyền |
| Bản thử tách biệt | UAT worktree :4000 (`uat:deploy <ref>`) | Dùng làm canary cho tầng cứng |
| Kênh agent → backend | MCP server `taskboard` (`mcp/permission.ts`) | Hiện chỉ có tool `approve` |
| Lịch | `schedules`, `scheduler.ts` | Dùng cho Retro định kỳ |

### 0.2 Còn thiếu
1. Thực thể **Mục tiêu** (Goal) ở trên task.
2. **Vòng lặp điều phối**: hiện mọi task đều dừng ở Review chờ người.
3. **Cổng kiểm chứng tự động** để thay một phần việc duyệt tay.
4. **Kênh để agent đề xuất task.**
5. **Thước đo chất lượng của engine** (bộ golden tasks). Thiếu thước đo này thì tự cải thiện chỉ là tự thay đổi.

---

## 1. Khái niệm

| Thuật ngữ | Nghĩa |
|---|---|
| **Mục tiêu** (Goal) | Một ý tưởng người dùng đưa vào, gồm mô tả, tiêu chí hoàn thành, project, budget, mức tự chủ. Sở hữu một cây task |
| **Vai trò task** (`role`) | `worker` (task thường, như hiện tại) · `planner` · `reviewer` · `evaluator` · `retro`. Bốn vai trò sau luôn chạy chỉ đọc (`planMode = only`) |
| **Planner** | Lượt đọc project và ý tưởng, xuất **bản kế hoạch**: danh sách task có mã, prompt, phụ thuộc, phạm vi ghi, tiêu chí chấp nhận |
| **Reviewer** | Lượt đọc diff của một task worker và trả về `pass` hoặc `fail` kèm danh sách vấn đề. Ưu tiên agent khác với agent đã làm |
| **Evaluator** | Lượt đối chiếu kết quả của cả Mục tiêu với tiêu chí hoàn thành. Còn thiếu thì đề xuất task bổ sung (một **vòng lập lại kế hoạch**) |
| **Nhánh Mục tiêu** | `goal/<id>`. Task worker tách nhánh từ đây, qua cổng thì tự merge vào đây. Merge `goal/<id>` vào nhánh chính luôn do người làm |
| **Mức tự chủ** | L0–L3, xem FR-130 |
| **Cổng kiểm chứng** | Tập điều kiện để một task được tự Approve, xem FR-132 |
| **Cầu chì** | Giới hạn làm Mục tiêu tạm dừng: budget, số task, độ sâu, số vòng, số lần lỗi liên tiếp, xem FR-160 |
| **Tín hiệu** | Sự kiện trong lịch sử dùng để tự cải thiện: run lỗi, Request changes, quyền bị từ chối, nâng model, chi phí bất thường |
| **Đề xuất cải tiến** | Thay đổi do Retro sinh ra, chờ áp dụng ở **Hộp thư cải tiến** |
| **Project Self** | Project trỏ tới chính repo của Task Board |
| **Lõi bất biến** | Các file mà task tự cải tiến không được sửa, xem FR-152 |
| **Golden tasks** | Bộ task mẫu cố định, có lệnh chấm tự động, dùng để đo chất lượng engine giữa hai phiên bản |

---

## 2. Luồng tổng thể

```
 Ý tưởng
   │ tạo Mục tiêu (mô tả, tiêu chí hoàn thành, budget, mức tự chủ)
   ▼
[Planner]  chỉ đọc ──► Bản kế hoạch (JSON) ──► kiểm tra I1–I7 + cầu chì
   │                                             │
   │                      L0/L1: người duyệt cây task │ L2/L3: duyệt hoặc tự duyệt (FR-131)
   ▼                                             ▼
Tạo task worker trên nhánh goal/<id> ──► chạy như hiện tại (deps, slot, budget, model)
   │ xong
   ▼
[Cổng kiểm chứng]  test · typecheck · phạm vi ghi · rủi ro · kích thước diff · [Reviewer]
   ├─ đạt, L≥2 ──► tự Approve, merge vào goal/<id>
   ├─ đạt, L1  ──► Review chờ người (kèm kết quả cổng)
   └─ không đạt ─► Request changes tự động (tối đa N lần) ──► vẫn hỏng thì Failed
   │ mọi task worker Done
   ▼
[Evaluator]  đối chiếu tiêu chí hoàn thành
   ├─ đạt ──► Mục tiêu "Chờ nghiệm thu" ──► người merge goal/<id> ──► Done
   └─ thiếu ─► vòng lập lại kế hoạch (≤ R vòng) ──► quay lại Planner với danh sách thiếu
   │
   ▼
[Retro]  (sau mỗi Mục tiêu, và định kỳ) ──► Hộp thư cải tiến ──► tầng mềm / tầng cứng
```

---

## Phần A. Mục tiêu và Planner (P11)

### A1. Quyết định thiết kế

| # | Quyết định | Lý do |
|---|---|---|
| D1 | **Planner là một task `role = planner`** chạy qua CLI như mọi task, không phải lời gọi riêng | Giữ ràng buộc C1 (không gọi Anthropic API trực tiếp). Dùng lại slot, budget, model, log, Telegram |
| D2 | **Bản kế hoạch dùng đúng schema import** (cột Mã, tiêu đề, prompt, phụ thuộc, model, mức quyền, cách làm, phạm vi ghi, tag, agent), thêm cột `acceptance` cho từng task | Validator I1–I7 đã có test (AC-14..21). Màn duyệt cây task dùng lại màn xem trước khi import |
| D3 | **Mục tiêu gắn với đúng một project** | FR-08 chỉ cho phụ thuộc trong cùng project. Ý tưởng chạm nhiều repo thì tách thành nhiều Mục tiêu |
| D4 | **Mục tiêu có mức tự chủ ≥ L2 bắt buộc dùng Nhánh git riêng** | Tự Approve chỉ an toàn khi có nhánh để gom và một bước merge cuối do người làm. Mode Ghi thẳng giữ được cho L0/L1 |
| D5 | **Agent đề xuất task qua tool MCP `propose_tasks`**, không ghi thẳng DB | Server kiểm tra lại mọi đề xuất (I1–I7, cầu chì). Đề xuất là dữ liệu do agent tạo, có thể chứa prompt injection từ nội dung repo |

### A2. Yêu cầu chức năng

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-120 | **Tạo Mục tiêu**: tiêu đề, ý tưởng (Markdown, có thể đính kèm tệp theo FR-65), project, tiêu chí hoàn thành (danh sách; để trống thì Planner đề xuất và người duyệt), budget USD (mặc định lấy từ cài đặt, xem FR-161), mức tự chủ (mặc định L1), agent và model cho Planner (mặc định theo project) | Must |
| FR-121 | Tạo Mục tiêu xong thì tự tạo và đưa vào hàng đợi một task **Planner**. Prompt hệ thống của Planner yêu cầu: đọc project, chia ý tưởng thành task nhỏ chạy được độc lập trong một lượt, mỗi task có phạm vi ghi hẹp nhất có thể và tiêu chí chấp nhận kiểm chứng được, trả về **một khối JSON** theo schema D2 ở cuối kết quả. Agent vẫn hỏi lại được bằng `AskUserQuestion` (FR-40) | Must |
| FR-122 | Đọc bản kế hoạch từ kết quả Planner. JSON hỏng hoặc thiếu trường thì **resume Planner một lần** kèm lỗi cụ thể. Vẫn hỏng thì Mục tiêu chuyển *Cần người* và hiện kết quả thô | Must |
| FR-123 | **Màn Duyệt kế hoạch Mục tiêu**: hiện cây task (theo phụ thuộc), lỗi I1–I7, tổng ước tính chi phí nếu có (F3), các cầu chì sắp chạm. Người dùng sửa, xoá, thêm, gộp task, rồi chọn **Duyệt** (tạo task trong một transaction như I2), **Góp ý** (resume Planner kèm góp ý) hoặc **Huỷ Mục tiêu** | Must |
| FR-124 | Task tạo từ Mục tiêu có `goal_id`, `role = worker`, `plan_code` (mã trong bản kế hoạch) và `acceptance`. `acceptance` được gắn vào prompt khi chạy, dưới tiêu đề *"Tiêu chí chấp nhận"* | Must |
| FR-125 | **Trang Mục tiêu**: danh sách Mục tiêu (trạng thái, tiến độ `Done/tổng`, chi phí/budget, mức tự chủ, vòng hiện tại). Trang chi tiết có cây task, dòng thời gian (Planner, duyệt, task, cổng, Evaluator), bản kế hoạch từng vòng. Trên Board có bộ lọc theo Mục tiêu, thẻ task hiện tên Mục tiêu | Must |
| FR-126 | **Tool MCP `propose_tasks`** trong server `taskboard`, chỉ bật cho task thuộc Mục tiêu. Đầu vào cùng schema D2, kèm `reason`. Server kiểm tra I1–I7 và cầu chì rồi lưu thành **đề xuất chờ duyệt**. Ở L3, đề xuất hợp lệ được tạo ngay (FR-130). Tool trả về cho agent kết quả: đã nhận, bị từ chối kèm lý do, hoặc đã tạo kèm `#id` | Should |
| FR-127 | Trạng thái Mục tiêu: `planning` → `awaiting_plan_approval` → `running` → `evaluating` → `awaiting_acceptance` → `done`, cộng các trạng thái `paused` (cầu chì hoặc người dừng), `needs_human` và `cancelled`. Huỷ Mục tiêu thì dừng task đang chạy, đưa task chưa chạy về Backlog và giữ lại nhánh `goal/<id>` | Must |

### A3. Trạng thái Mục tiêu

```
planning ─► awaiting_plan_approval ─► running ─► evaluating ─┬─► awaiting_acceptance ─► done
   ▲                                    │  ▲                  │
   └────────── vòng lập lại kế hoạch ───┼──┼──────────────────┘ (còn thiếu, chưa quá R vòng)
                                        ▼  │
                                      paused / needs_human ──(người tiếp tục)
mọi trạng thái ─► cancelled
```

---

## Phần B. Vòng lặp tự chạy (P12)

### B1. Mức tự chủ

| Mức | Duyệt kế hoạch | Task worker xong | Lập lại kế hoạch | Merge `goal/<id>` |
|---|---|---|---|---|
| **L0** Chỉ lập kế hoạch | Người | Không tạo task, Mục tiêu dừng ở bản kế hoạch đã duyệt (xuất ra file import được) | — | — |
| **L1** Tự chạy, duyệt từng task | Người | Review như hiện tại, kèm kết quả cổng | Người bấm | Người |
| **L2** Tự duyệt khi qua cổng | Người | Qua cổng thì tự Approve và merge vào `goal/<id>`. Không qua thì tự Request changes | Người bấm | Người |
| **L3** Tự lập lại kế hoạch | Vòng đầu: người. Vòng sau: tự duyệt nếu không chạm cầu chì | Như L2 | Tự động, ≤ R vòng | **Người** |

Ở mọi mức, **merge vào nhánh chính luôn là người** làm.

### B2. Yêu cầu chức năng

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-130 | Mục tiêu có thuộc tính `autonomy` ∈ `L0..L3`, đổi được khi Mục tiêu đang `paused` hoặc `awaiting_plan_approval`. Nâng lên L2/L3 phải xác nhận và kiểm tra D4 | Must |
| FR-131 | **Nhánh Mục tiêu**: khi duyệt kế hoạch, tạo nhánh `goal/<id>` từ nhánh chính của project. Task worker tạo worktree từ `goal/<id>` thay vì từ nhánh chính. Approve (tay hoặc tự động) thì merge nhánh task vào `goal/<id>`. Merge bị conflict thì task chạy lại trên `goal/<id>` mới nhất (một lần). Vẫn conflict thì *Cần người* | Must |
| FR-132 | **Cổng kiểm chứng** chạy tự động khi task worker xong, trước khi vào Review. Gồm: ① lệnh test và typecheck của project (`testCommand`) đạt; ② không có file ngoài phạm vi ghi (FR-49); ③ không có lệnh rủi ro cao đã chạy (P7-04); ④ diff ≤ `maxDiffLines` (mặc định 800); ⑤ Reviewer trả `pass` (FR-133). Mỗi điều kiện bật hoặc tắt được theo Mục tiêu. Kết quả từng điều kiện hiện ở trang Review và thẻ task | Must |
| FR-133 | **Reviewer**: lượt chỉ đọc trên worktree của task. Prompt gồm prompt gốc, `acceptance`, diff và kết quả test. Trả JSON `{verdict: pass\|fail, issues: [{file, line?, severity, message}]}`. Chọn agent: một agent **khác** agent đã làm nếu có cài đặt, nếu không thì cùng agent nhưng phiên mới. `issues` mức `blocker` mới làm cổng hỏng, mức khác chỉ hiện làm ghi chú | Should |
| FR-134 | **Cổng hỏng ở L2/L3**: tự Request changes (resume) với nội dung là các điều kiện hỏng và `issues`. Tối đa `maxAutoFix` lần (mặc định 2). Hết lượt thì task chuyển Review với nhãn *"Cổng không đạt"* và Mục tiêu sang `needs_human` nếu có task khác đang chờ task này | Must |
| FR-135 | **Evaluator**: khi mọi task worker của vòng hiện tại đã Done, chạy lượt chỉ đọc trên `goal/<id>`. Đầu ra JSON `{met: [..], missing: [{criterion, evidence, suggestion}]}`. Không thiếu gì thì Mục tiêu sang `awaiting_acceptance` | Must |
| FR-136 | **Vòng lập lại kế hoạch**: Evaluator báo thiếu thì Planner chạy lại, nhận ý tưởng gốc, bản kế hoạch cũ, `missing` và danh sách task đã Done, rồi chỉ đề xuất task **bổ sung**. L1/L2 chờ người bấm *Lập lại kế hoạch*. L3 tự chạy và tự duyệt nếu không chạm cầu chì. Tối đa `maxRounds` vòng (mặc định 2) | Must |
| FR-137 | **Nghiệm thu**: trang Mục tiêu ở `awaiting_acceptance` hiện tổng diff `goal/<id>` so với nhánh chính, kết quả Evaluator, tổng chi phí. Thao tác: **Nghiệm thu và merge**, **Nghiệm thu không merge**, **Góp ý** (mở vòng lập lại kế hoạch với góp ý của người, không tính vào `maxRounds`) | Must |
| FR-138 | Thông báo (web, Telegram) cho các mốc: kế hoạch chờ duyệt (kèm nút **Duyệt** như FR-106), cổng không đạt, Mục tiêu `paused` hoặc `needs_human`, chờ nghiệm thu | Should |
| FR-139 | Task worker trong Mục tiêu ở L2/L3 **không** tự nâng mức quyền. Mức quyền lấy từ bản kế hoạch, nhưng không được cao hơn mức quyền của project | Must |

---

## Phần C. Tự cải thiện mềm (P13)

Tầng này chỉ thay đổi **dữ liệu và cấu hình**, không sửa code. Mọi thay đổi đều có phiên bản và hoàn tác được.

### C1. Quyết định thiết kế

| # | Quyết định | Lý do |
|---|---|---|
| D6 | **Prompt hệ thống của Planner, Reviewer, Evaluator và Retro lưu trong DB, có phiên bản**, không viết cứng trong code | Engine cải thiện được cách nó làm việc mà không cần sửa code. Bản mặc định vẫn nằm trong code để khôi phục |
| D7 | **Retro chỉ đề xuất, không tự áp dụng** ở bản 1 | Chưa có số liệu về chất lượng đề xuất. Xem lại sau 4 tuần (mục 9) |
| D8 | Thay đổi file trong repo (ví dụ `CLAUDE.md` của project) **không** áp dụng qua Hộp thư, mà chuyển thành task worker có Review | Thay đổi file phải có diff và đi qua luồng duyệt sẵn có |

### C2. Yêu cầu chức năng

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-140 | **Ghi tín hiệu** vào bảng `signals` khi: run Failed (kèm `fail_kind`), Request changes (kèm nội dung), quyền bị từ chối, nâng model (P5-06), cổng kiểm chứng hỏng (kèm điều kiện), chi phí run > p90 cùng tag × model, Evaluator báo thiếu, người sửa bản kế hoạch trước khi duyệt (kèm diff kế hoạch) | Must |
| FR-141 | **Retro**: task `role = retro` chỉ đọc, chạy khi Mục tiêu Done hoặc bị huỷ, và theo lịch (mặc định thứ Hai hằng tuần qua `schedules`). Đầu vào là tóm tắt tín hiệu trong khoảng thời gian (gom nhóm, không gửi log thô). Đầu ra JSON danh sách đề xuất | Must |
| FR-142 | **Loại đề xuất**: `template` (sửa hoặc thêm template prompt) · `rule` (allowlist, mở rộng P7-02) · `model_table` (bảng tag × model của Lớp 2) · `engine_prompt` (prompt Planner/Reviewer/Evaluator/Retro) · `project_setting` (testCommand, maxDiffLines, phạm vi ghi mặc định) · `repo_change` (theo D8: tạo task) · `engine_code` (chuyển sang Phần D). Mỗi đề xuất có lý do, tín hiệu dẫn chứng (link tới run/task) và bản trước/sau | Must |
| FR-143 | **Hộp thư cải tiến**: danh sách đề xuất, lọc theo loại và trạng thái. Thao tác **Áp dụng** (có thể sửa trước), **Bỏ qua** (kèm lý do, Retro sau sẽ không đề xuất lại cùng nội dung), **Tạo task** (với `repo_change`/`engine_code`). Badge số đề xuất mới ở sidebar | Must |
| FR-144 | Mọi thay đổi áp dụng từ Hộp thư được ghi vào `config_versions` (đối tượng, bản trước, bản sau, nguồn). Có nút **Hoàn tác** về bản trước | Must |
| FR-145 | Đề xuất loại `engine_prompt` chỉ áp dụng được sau khi chạy bộ golden tasks (FR-155) với prompt mới, và kết quả không kém bản hiện tại theo ngưỡng FR-156. Chưa có bộ golden tasks thì loại này bị khoá | Should |

---

## Phần D. Tự cải thiện cứng (P14)

Engine sửa **code của chính nó**. Đây là phần rủi ro nhất. Nguyên tắc: **engine không bao giờ tự đưa code mới vào instance đang chạy nó, và không tự nới rào chắn của chính nó.**

### D1. Quyết định thiết kế

| # | Quyết định | Lý do |
|---|---|---|
| D9 | Chỉ hỗ trợ khi chạy **từ mã nguồn** (`npm start` trong repo). Bản extension `.vsix` không có Project Self | Bản đóng gói không có repo để sửa và không có UAT |
| D10 | **Canary luôn là UAT** (`uat:deploy <nhánh>`), không phải DEV | DEV dùng `tsx watch`: Claude sửa `server/src` thì server khởi động lại và task đang chạy bị Failed (NFR-05) |
| D11 | **Người merge.** Engine chỉ tạo nhánh, báo cáo và (nếu có `gh`) PR | Tự merge có nghĩa là code mới tự quyết định có thay chính nó hay không |
| D12 | **Lõi bất biến được chặn bằng FR-49 (chặn cứng)**, không chỉ ghi trong prompt | Prompt có thể bị bỏ qua. FR-49 chặn ở tầng công cụ, cho cả Claude, Codex và Antigravity |

### D2. Yêu cầu chức năng

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-150 | **Project Self**: project có `repoPath` trùng repo của chính Task Board thì được đánh dấu `isSelf` (tự nhận diện, hiện nhãn trên UI). Project Self luôn dùng Nhánh git riêng, không đổi được | Must |
| FR-151 | Task trên Project Self (kể cả task không thuộc Mục tiêu) luôn có **phạm vi ghi phủ định** là danh sách lõi bất biến (FR-152), ghép với phạm vi ghi riêng của task | Must |
| FR-152 | **Lõi bất biến** mặc định: `server/src/auth.ts`, `requestGuard.ts`, `writeScopeGuard.ts`, `budget.ts`, `budgetService.ts`, `apiKeyBroker.ts`, `secretBox.ts`, `mcp/permission.ts`, `permissionTool.ts`, `hooks/apikey.ts`, file cấu hình cổng kiểm chứng và cầu chì, danh sách lõi bất biến, `eval/golden/**` và `scripts/uat.mjs`. Danh sách chỉ sửa được bằng tay ngoài Task Board (file trong repo, không có API sửa) | Must |
| FR-153 | **Kiểm tra bắt buộc** cho task Self trước khi vào Review: `npm run typecheck`, `npm test -w server`, `npm run ext:build`. Không tắt được | Must |
| FR-154 | **Canary**: qua FR-153 thì nút **Thử trên UAT** (ở L2/L3 thì tự chạy): `uat:deploy <nhánh>`, chờ `/api/health`, chạy bộ golden tasks trên UAT (FR-155). UAT đang có task chạy thì chờ, không dùng `--force` | Must |
| FR-155 | **Bộ golden tasks** ở `eval/golden/`: mỗi task gồm repo mẫu (thư mục fixture, chép ra thư mục tạm khi chạy), prompt hoặc ý tưởng (để thử cả luồng Mục tiêu), mức tự chủ, và **lệnh chấm** trả exit code 0/1. Kết quả lưu vào `eval_runs`: phiên bản (commit), từng task đạt hay không, chi phí, thời gian, số lần Request changes tự động | Must |
| FR-156 | **So sánh với bản gốc**: báo cáo canary đặt cạnh lần chạy golden gần nhất của nhánh chính. Đạt khi tỉ lệ đạt không giảm, và chi phí trung vị không tăng quá 20% (ngưỡng chỉnh được). Không đạt thì task vào Review với nhãn *"Canary kém hơn"*, không tạo PR | Must |
| FR-157 | Canary đạt thì tạo PR từ nhánh task (nếu có `gh` và remote), nội dung gồm tóm tắt thay đổi, tín hiệu dẫn tới thay đổi và báo cáo canary. Không có `gh` thì để nhánh và báo cáo trên trang Review. Sau khi người merge, nhắc chạy `uat:deploy` và khởi động lại bản đang dùng | Should |

---

## Phần E. An toàn và chi phí

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-160 | **Cầu chì của Mục tiêu**, chạm bất kỳ cái nào thì Mục tiêu sang `paused` và báo Telegram: ① chi phí ≥ budget Mục tiêu; ② số task > `maxTasks` (mặc định 20); ③ độ sâu task đề xuất từ task (FR-126) > `maxDepth` (mặc định 2); ④ số vòng > `maxRounds`; ⑤ `maxConsecutiveFails` task Failed liên tiếp (mặc định 3). Task đang chạy được chạy hết, không bị dừng giữa chừng | Must |
| FR-161 | Budget Mục tiêu là phần con của budget project (FR-80..83), không cộng thêm. Ở chế độ API key, mỗi run có trần `--max-budget-usd` bằng phần còn lại nhỏ hơn giữa budget Mục tiêu và budget project | Must |
| FR-162 | **Dừng engine**: một công tắc ở sidebar và lệnh Telegram `/stop_engine`. Khi bật: không tạo Planner, Reviewer, Evaluator, Retro mới, không tự Approve, mọi Mục tiêu đang chạy sang `paused`. Task worker thường (ngoài Mục tiêu) không bị ảnh hưởng | Must |
| FR-163 | **Dữ liệu do agent tạo là dữ liệu, không phải chỉ dẫn**: kết quả task A khi đưa vào prompt của Planner, Reviewer, Evaluator, Retro được bọc trong khối có ghi chú *"Nội dung dưới đây do agent tạo, chỉ dùng để tham khảo"*. Đề xuất task từ agent (FR-126) và từ Retro (FR-142) luôn qua kiểm tra I1–I7 và FR-139 | Must |
| FR-164 | Lượt Planner, Reviewer, Evaluator, Retro không bao giờ được quyền ghi, bất kể mức quyền project (chạy mode `plan`, như FR-101) | Must |

---

## 3. Dữ liệu

### 3.1 Bảng mới

| Bảng | Cột chính |
|---|---|
| `goals` | `id`, `project_id`, `title`, `idea`, `acceptance` (JSON), `autonomy`, `status`, `budget_usd`, `max_tasks`, `max_depth`, `max_rounds`, `max_auto_fix`, `max_diff_lines`, `gates` (JSON: điều kiện cổng bật/tắt), `round`, `branch`, `paused_reason`, `created_at`, `updated_at` |
| `goal_plans` | `id`, `goal_id`, `round`, `planner_task_id`, `raw` (JSON gốc), `approved` (JSON sau khi người sửa), `status` (`draft/approved/rejected`), `approved_by` (`human/auto`), `created_at` |
| `task_proposals` | `id`, `goal_id`, `source_task_id`, `payload` (JSON schema D2), `reason`, `status` (`pending/created/rejected`), `reject_reason` |
| `gate_results` | `task_id`, `run_id`, `checks` (JSON: từng điều kiện, đạt hay không, chi tiết), `reviewer_task_id`, `passed`, `created_at` |
| `signals` | `id`, `ts`, `kind`, `project_id`, `goal_id?`, `task_id?`, `run_id?`, `data` (JSON) |
| `improvement_proposals` | `id`, `retro_task_id`, `kind`, `target`, `before`, `after`, `reason`, `evidence` (JSON danh sách run/task), `status` (`new/applied/dismissed/tasked`), `dismiss_reason`, `fingerprint` (để không đề xuất lại) |
| `config_versions` | `id`, `target` (ví dụ `template:<id>`, `engine_prompt:planner`), `before`, `after`, `source` (`manual/proposal:<id>`), `ts` |
| `engine_prompts` | `role`, `version`, `content`, `active` |
| `eval_runs` | `id`, `ref` (commit/nhánh), `env` (`uat/dev`), `started_at`, `finished_at`, `results` (JSON theo từng golden task), `pass_rate`, `median_cost`, `median_duration` |

### 3.2 Cột mới

| Bảng | Cột |
|---|---|
| `tasks` | `goal_id`, `role` (mặc định `worker`), `plan_code`, `acceptance`, `parent_task_id` (task đề xuất ra task này, dùng tính độ sâu) |
| `projects` | `is_self` (tính khi lưu project), `test_command` nếu chưa có ở cấp project |
| `settings` | `engineStopped`, mặc định cho Mục tiêu (`goalDefaults`), `retroCron` |

Chuyển đổi: task cũ có `role = worker`, `goal_id = NULL`. Không đổi hành vi của task ngoài Mục tiêu.

---

## 4. API (tóm tắt)

| Method | Đường dẫn | Mục đích |
|---|---|---|
| `GET/POST` | `/api/goals` | Danh sách, tạo Mục tiêu (FR-120) |
| `GET/PATCH/DELETE` | `/api/goals/:id` | Chi tiết, sửa mức tự chủ hoặc cầu chì, huỷ |
| `POST` | `/api/goals/:id/plan/approve` · `/plan/feedback` | Duyệt hoặc góp ý bản kế hoạch (FR-123) |
| `POST` | `/api/goals/:id/replan` · `/accept` · `/pause` · `/resume` | FR-136, FR-137, FR-160 |
| `GET/POST` | `/api/goals/:id/proposals[/:pid/approve\|reject]` | Đề xuất task từ agent (FR-126) |
| `POST` | `/api/internal/propose-tasks` | MCP `propose_tasks` gọi về, chỉ localhost và có token của run (như `/api/internal/api-key`) |
| `GET/POST` | `/api/improvements[/:id/apply\|dismiss\|task]` | Hộp thư cải tiến (FR-143) |
| `POST` | `/api/config-versions/:id/revert` | Hoàn tác (FR-144) |
| `GET/POST` | `/api/eval/runs` | Xem, chạy golden tasks (FR-155) |
| `POST` | `/api/engine/stop` · `/api/engine/start` | FR-162 |

Sự kiện WebSocket mới: `goal.updated`, `goal.plan_ready`, `gate.result`, `improvement.new`, `eval.updated`.

---

## 5. Tiêu chí chấp nhận

### Phần A
- **AC-72.** Tạo Mục tiêu "Thêm trang Giới thiệu" ở L1 cho project có git: tự tạo task Planner. Planner xong thì Mục tiêu sang `awaiting_plan_approval`, màn duyệt hiện cây task và không có lỗi.
- **AC-73.** Planner trả JSON hỏng: hệ thống resume Planner đúng một lần kèm lỗi. Lần hai vẫn hỏng thì Mục tiêu sang `needs_human` và hiện kết quả thô.
- **AC-74.** Bản kế hoạch có phụ thuộc vòng tròn hoặc phụ thuộc tới mã không tồn tại: màn duyệt báo lỗi theo I4, nút Duyệt bị khoá.
- **AC-75.** Duyệt kế hoạch 5 task: 5 task được tạo trong một transaction, có `goal_id`, `plan_code`, phụ thuộc đúng. Prompt khi chạy có mục "Tiêu chí chấp nhận".
- **AC-76.** Task trong Mục tiêu gọi `propose_tasks` ở L1: đề xuất ở trạng thái `pending`, không có task mới. Ở L3: task được tạo, `parent_task_id` đúng. Đề xuất làm độ sâu vượt `maxDepth` bị từ chối và agent nhận lý do.
- **AC-77.** Huỷ Mục tiêu đang chạy: task Running bị dừng, task Queued về Backlog, nhánh `goal/<id>` vẫn còn.

### Phần B
- **AC-78.** Đặt Mục tiêu L2 cho project dùng mode Ghi thẳng: bị từ chối, có thông báo yêu cầu Nhánh git riêng (D4).
- **AC-79.** L2, task worker xong, test đạt, Reviewer `pass`: task tự Approve, merge vào `goal/<id>`, nhánh chính không đổi.
- **AC-80.** L2, test hỏng: task tự Request changes kèm output test. Sau `maxAutoFix` lần vẫn hỏng thì task vào Review với nhãn "Cổng không đạt".
- **AC-81.** L1, task xong: task vào Review như hiện tại, trang Review hiện kết quả từng điều kiện cổng, không tự Approve.
- **AC-82.** Task sửa file ngoài phạm vi ghi (giả lập bằng agent giả): điều kiện ② hỏng, task không được tự Approve.
- **AC-83.** Reviewer chọn agent khác khi máy có cả Claude và Codex. Chỉ có Claude thì Reviewer chạy Claude với phiên mới, log ghi rõ.
- **AC-84.** Mọi task Done, Evaluator báo thiếu 1 tiêu chí ở L3: Planner vòng 2 chạy với `missing`, chỉ đề xuất task bổ sung, tự duyệt. Vượt `maxRounds` thì Mục tiêu sang `paused`.
- **AC-85.** Nghiệm thu và merge: `goal/<id>` merge vào nhánh chính, Mục tiêu sang `done`. Ở mọi mức tự chủ, không có đường nào merge vào nhánh chính mà không qua thao tác của người.

### Phần C
- **AC-86.** Request changes và run Failed tạo bản ghi `signals` đúng loại, có liên kết run/task.
- **AC-87.** Retro trên dữ liệu có 3 lần bị từ chối cùng một lệnh an toàn: sinh đề xuất `rule`. Áp dụng thì rule có hiệu lực. Hoàn tác thì rule mất, `config_versions` có hai bản ghi.
- **AC-88.** Bỏ qua một đề xuất: Retro lần sau với cùng tín hiệu không đề xuất lại (theo `fingerprint`).
- **AC-89.** Đề xuất `engine_prompt` khi chưa có bộ golden tasks: nút Áp dụng bị khoá, có giải thích.

### Phần D
- **AC-90.** Thêm project trỏ tới repo Task Board: tự có nhãn Self, mode giao output khoá ở Nhánh git riêng.
- **AC-91.** Task Self cố sửa `server/src/auth.ts`: lệnh bị từ chối ở tầng công cụ (FR-49) với cả Claude và Codex.
- **AC-92.** Task Self có typecheck hỏng: không có nút Thử trên UAT, không chạy canary.
- **AC-93.** Canary trên UAT: chạy hết golden tasks, lưu `eval_runs`, báo cáo so với nhánh chính. Tỉ lệ đạt giảm thì nhãn "Canary kém hơn" và không tạo PR.
- **AC-94.** Trong suốt luồng canary, instance đang chạy (DEV hoặc `npm start`) không khởi động lại và task đang chạy của nó không bị ảnh hưởng.

### Phần E
- **AC-95.** Bật Dừng engine khi 2 Mục tiêu đang chạy: cả hai sang `paused`, không tạo Reviewer/Evaluator mới, task đang chạy chạy hết, task thường ngoài Mục tiêu vẫn chạy được. Chi phí Mục tiêu chạm budget: Mục tiêu sang `paused`, Telegram nhận tin.

---

## 6. Spike cần làm trước

| Mã | Câu hỏi | Cách kiểm chứng | Ảnh hưởng |
|---|---|---|---|
| E-S1 | Planner xuất JSON đúng schema ổn định đến đâu qua `claude -p` ở mode `plan`? CLI có cách ép đầu ra theo schema không, hay phải trích khối ```json cuối kết quả? | Chạy Planner trên 5 ý tưởng mẫu × 3 lần, đếm số lần JSON hợp lệ ngay lần đầu | FR-121, FR-122 |
| E-S2 | Tool MCP mới (`propose_tasks`) trong server `taskboard` có gọi được từ cả lượt mode `plan` không, và Codex/Antigravity có dùng được không? | Task thử gọi tool ở cả 3 agent | FR-126 |
| E-S3 | Tự merge nhánh task vào `goal/<id>`: tần suất conflict khi 3–5 task chạy song song trên cùng nhánh gốc | Chạy một Mục tiêu mẫu 5 task trên repo này ở L2 | FR-131, `max_parallel` mặc định cho Mục tiêu |
| E-S4 | Chi phí Reviewer so với task worker | Đo trên 10 task đã có | FR-133, có nên bật Reviewer mặc định |
| E-S5 | Điều khiển UAT bằng API để chạy golden tasks (đăng nhập bằng token, cách ly dữ liệu, thời gian chạy) | Chạy 3 golden task trên UAT bằng script | FR-154, FR-155 |

Kết quả ghi vào [P0-SPIKE.md](P0-SPIKE.md).

---

## 7. Chỉ số thành công

| Chỉ số | Cách đo | Mục tiêu sau 4 tuần |
|---|---|---|
| Tỉ lệ bản kế hoạch được duyệt không sửa hoặc sửa ít (< 20% task) | `goal_plans.raw` so với `approved` | ≥ 50% |
| Tỉ lệ Mục tiêu đến `awaiting_acceptance` mà không `needs_human` | `goals` | ≥ 60% ở L2 |
| Tỉ lệ task tự Approve ở L2 mà người sau đó không phải sửa khi nghiệm thu | `gate_results` + góp ý nghiệm thu | ≥ 80% |
| Chi phí của Planner + Reviewer + Evaluator / tổng chi phí Mục tiêu | `tasks.role` | ≤ 30% |
| Số đề xuất cải tiến được áp dụng / tổng đề xuất | `improvement_proposals` | Theo dõi. < 20% thì xem lại prompt Retro |
| Tỉ lệ đạt golden tasks theo phiên bản | `eval_runs` | Không giảm qua các lần merge |

---

## 8. Thứ tự triển khai đề xuất

| Bước | Nội dung | Phụ thuộc |
|---|---|---|
| P11-01 | Spike E-S1, E-S2 | — |
| P11-02 | Bảng `goals`, `goal_plans`; cột mới của `tasks`; API Mục tiêu | P11-01 |
| P11-03 | Task Planner, đọc và kiểm tra bản kế hoạch (FR-121, FR-122) | P11-02 |
| P11-04 | Màn Duyệt kế hoạch (dùng lại màn xem trước của import), trang Mục tiêu (FR-123, FR-125) | P11-03 |
| P11-05 | Tool MCP `propose_tasks` (FR-126) | P11-02 |
| P12-01 | Spike E-S3, E-S4 | P11 |
| P12-02 | Nhánh Mục tiêu, tự merge (FR-131) | P12-01 |
| P12-03 | Cổng kiểm chứng, Reviewer, tự Request changes (FR-132..134) | P12-02 |
| P12-04 | Evaluator, vòng lập lại kế hoạch, nghiệm thu (FR-135..137) | P12-03 |
| P12-05 | Cầu chì, Dừng engine, Telegram (FR-138, FR-160..164) | P12-03 |
| P13-01 | `signals`, `engine_prompts`, `config_versions` (FR-140, FR-144, D6) | P12 |
| P13-02 | Retro, Hộp thư cải tiến (FR-141..143) | P13-01 |
| P14-01 | Spike E-S5, bộ golden tasks đầu tiên (5–10 task), `eval_runs` (FR-155) | P12 |
| P14-02 | Project Self, lõi bất biến, kiểm tra bắt buộc (FR-150..153) | — |
| P14-03 | Canary UAT, so sánh, PR (FR-154, FR-156, FR-157); mở khoá FR-145 | P14-01, P14-02 |

Ước lượng: P11 3–4 ngày · P12 4–5 ngày · P13 2–3 ngày · P14 4–5 ngày.
**Nên làm P14-01 (golden tasks) sớm**, song song với P12. Đây vừa là điều kiện để mở P14 và FR-145, vừa là bộ kiểm thử hồi quy cho chính P12.

---

## 9. Câu hỏi cần chốt

| # | Câu hỏi | Đề xuất |
|---|---|---|
| Q1 | Mức tự chủ tối đa ở bản 1? | Làm đủ **L0–L3**, nhưng mức mặc định của Mục tiêu mới là **L1**. L3 chỉ bật được khi đã có ít nhất 3 Mục tiêu L2 nghiệm thu thành công trên project đó |
| Q2 | Có giữ nguyên tắc "engine không bao giờ tự merge vào nhánh chính, kể cả L3" không? | **Có**, gồm cả Project Self (D11) |
| Q3 | Engine chỉ cho project phần mềm, hay cả Mục tiêu phi code (nội dung, đăng bài theo [SPEC-SCHEDULED-PUBLISH.md](SPEC-SCHEDULED-PUBLISH.md))? | **Bản 1 chỉ phần mềm.** Cổng kiểm chứng FR-132 dựa vào test và diff. Mục tiêu phi code cần cổng khác (Reviewer đánh giá theo tiêu chí), để spec sau |
| Q4 | Reviewer bật mặc định không? | Bật ở L2/L3, tắt ở L1. Chốt lại sau spike E-S4 |
| Q5 | Retro có được tự áp dụng đề xuất rủi ro thấp (ví dụ `model_table`) không? | **Không** ở bản 1 (D7). Xem lại khi tỉ lệ áp dụng ≥ 70% trong 4 tuần |
| Q6 | Ai viết bộ golden tasks đầu tiên? | Chủ dự án chọn 5–10 task đã làm thật trên board (đã có kết quả được Approve), Claude chuyển thành fixture và lệnh chấm. Golden tasks nằm trong lõi bất biến nên engine không tự sửa được |
| Q7 | Planner có dùng model mạnh nhất mặc định không? | **Có (Opus)**. Kế hoạch sai làm hỏng cả cây task, còn lượt Planner chỉ đọc nên chi phí nhỏ so với tổng Mục tiêu |

---

## 10. Ngoài phạm vi (bản 1)

- Mục tiêu trải trên nhiều project hoặc nhiều repo.
- Mục tiêu phi code (Q3).
- Engine tự merge vào nhánh chính hoặc tự deploy bản mới cho chính nó.
- Engine tự sửa lõi bất biến, cầu chì hoặc bộ golden tasks.
- Nhiều người dùng duyệt chung một Mục tiêu.

---

## 11. Đã triển khai (P11 bản 1, 2026-12-01)

Câu hỏi mục 9 chưa chốt nên làm theo đề xuất mặc định: mức tự chủ chỉ có **L1**, Planner mặc định **Opus**, người duyệt kế hoạch, chỉ project phần mềm.

| Hạng mục | Trạng thái | Ghi chú |
|---|---|---|
| FR-120 Tạo Mục tiêu | ✅ | Form: project, tiêu đề, ý tưởng, tiêu chí (mỗi dòng một tiêu chí), model Planner, số task tối đa, budget. Budget **chỉ hiển thị**, chưa tự dừng (cầu chì ở P12) |
| FR-121 Planner | ✅ | Task "Chỉ kế hoạch" (`goal_role = planner`), ưu tiên cao, vào hàng đợi ngay. Prompt ở `web/src/lib/goal.ts` (`plannerPrompt`) |
| FR-122 Đọc bản kế hoạch | ✅ | Lấy khối ```json cuối cùng. Hỏng lần đầu trong vòng: tự góp ý (resume) một lần. Hỏng lần hai: hiện lỗi, người sửa tay hoặc Góp ý |
| FR-123 Màn duyệt kế hoạch | ✅ | Sửa mã, tiêu đề, prompt, model, phụ thuộc (bấm chọn), tiêu chí phủ, phạm vi ghi; thêm/xoá task. Tự kiểm tra bằng import dry-run (I1–I7) sau mỗi lần sửa. Hiện **thứ tự chạy theo đợt** (task cùng đợt chạy song song) và độ phủ tiêu chí. Duyệt / Góp ý / xem kết quả gốc |
| FR-124 Task worker | ✅ | Tạo qua `importTasks` trong một transaction, gắn `goal_id`, `goal_role`, `goal_round`, `plan_code`, `covers`. Tiêu chí chấp nhận và tiêu chí Mục tiêu được **ghi vào prompt lúc tạo** (thay vì gắn lúc chạy) để người dùng thấy đúng nội dung agent nhận |
| FR-125 Trang Mục tiêu | ✅ | `/goals`: danh sách, tiến độ, chi phí. `/goals/:id`: tab Kế hoạch, **Tiến trình (Gantt dùng chung với trang Công việc)**, Tiêu chí (ma trận tiêu chí × task), Ý tưởng. Menu có badge số Mục tiêu chờ bạn. TaskCard có nhãn `G3 · T2` |
| Lọc theo Mục tiêu trên Bảng | ✅ | Nhóm **Mục tiêu** trong panel Bộ lọc (chọn một, kèm số task khớp; hiện Mục tiêu đang chạy hoặc có task trên bảng). Lưu ở tham số `?goal=3`, có chip bỏ lọc trên thanh công cụ, mở từ nút "Xem trên Bảng" |
| FR-126 `propose_tasks` | ✅ (L1, chỉ Claude) | Tool trong MCP server `taskboard`, chỉ bật cho task worker của Mục tiêu (`TASKBOARD_PROPOSE=1`, có trong `--allowedTools`, kèm chỉ dẫn trong system prompt). Server kiểm tra: đúng Mục tiêu và còn chạy, tối đa 5 task mỗi lần, tổng task ≤ `maxTasks`, **độ sâu ≤ 2** (theo `parent_task_id`), mã không trùng task đã có, phụ thuộc trỏ tới mã trong đề xuất, mã task đã có của Mục tiêu hoặc `#id`, rồi import dry-run (I1–I7). Sai: từ chối ngay, agent nhận lý do, đề xuất vẫn được lưu để người xem. Đúng: chờ duyệt ở tab Kế hoạch (badge trên tab, menu và danh sách Mục tiêu). Duyệt: kiểm tra lại, tạo task trong một transaction, gắn `parent_task_id`. Huỷ Mục tiêu thì đề xuất đang chờ bị từ chối. Codex/Antigravity chưa có tool này |
| FR-127 Trạng thái, huỷ | ✅ | `planning → awaiting_plan_approval → running → awaiting_acceptance → done`, cùng `needs_human` (Planner lỗi) và `cancelled`. Huỷ: dừng task đang chạy, task trong hàng đợi về Chờ chạy |
| Nghiệm thu | ✅ (bản rút gọn) | Mọi task worker Done → chờ nghiệm thu → nút Nghiệm thu. Chưa có nhánh `goal/<id>` và Evaluator (P12) |
| View Tiến trình (trang Công việc) | ✅ | Cách xem thứ 4 (phím `4`): Gantt theo task hoặc theo slot, mũi tên phụ thuộc, dải số task chạy cùng lúc. `web/src/lib/timeline.ts` |

**Bổ sung so với thiết kế:** trường `covers` (task phủ tiêu chí nào) trong bản kế hoạch. Trường này là nguồn cho ma trận tiêu chí và cảnh báo tiêu chí chưa có task phủ.

**Dữ liệu:** bảng `goals`, `goal_plans`, `goal_proposals`; cột mới của `tasks`: `goal_id` (xoá Mục tiêu thì task giữ lại, `goal_id = NULL`), `goal_role`, `goal_round`, `plan_code`, `covers`, `parent_task_id`.

**API:** `GET/POST /api/goals`, `GET /api/goals/:id` (có `proposals`), `POST /api/goals/:id/plan/check | plan/approve | plan/feedback | cancel | accept`, `POST /api/goal-proposals/:pid/approve | reject`, `POST /api/internal/propose-tasks` (MCP gọi về, cần token nội bộ, chỉ localhost). WebSocket: `goal`, `goal_plan`, `goal_proposal`. `/api/state` có `goals`, `goalPlans`, `goalProposals`.

**Test:** `server/src/goal.test.ts` (đọc, kiểm tra, chuyển bản kế hoạch), `server/src/goals.test.ts` (luồng qua API: tạo, Planner xong, tự góp ý khi JSON hỏng, duyệt có sửa, tiêu chí do Planner đề xuất, huỷ, nghiệm thu, `propose_tasks` theo AC-76), `server/src/mcp/permission.test.ts` (tool `propose_tasks` của MCP server), `server/src/timeline.test.ts` (Gantt).

### P12-05 bản 1 (2026-12-02): an toàn khi Mục tiêu tự chạy

Làm trước phần còn lại của P12 vì ở L1 task worker đã tự chạy. Không cần spike.

| Hạng mục | Trạng thái | Ghi chú |
|---|---|---|
| Tạm dừng / Tiếp tục Mục tiêu | ✅ | Trạng thái `paused` kèm `pausedBy` (`user`, `fuse`, `engine`) và `pausedFrom`. Task Queued của Mục tiêu được giữ lại trong hàng đợi (`blockedReason` hiện trên thẻ), task đang chạy được chạy hết. Thay đổi trong lúc dừng (Planner xong, task xong) chỉ ghi vào `pausedFrom`. Kế hoạch vẫn duyệt được khi đang dừng |
| FR-160 Cầu chì | ✅ ①②⑤, ③ ở FR-126 | ① chi phí ≥ budget Mục tiêu; ② số task worker > `maxTasks`; ⑤ 3 task worker kết thúc liên tiếp ở Failed. Kiểm tra khi task đổi trạng thái và khi run kết thúc, chỉ lúc `planning` / `running`. Tiếp tục khi budget còn chạm thì phải đặt budget mới (mã lỗi `FUSE`); chuỗi lỗi liên tiếp tính lại từ lúc Tiếp tục. ④ số vòng làm cùng P12-04 |
| FR-162 Dừng engine | ✅ | Nút ở sidebar, dải báo đầu trang, lệnh Telegram `/stop_engine`, `/start_engine`, `/engine`. Dừng: Mục tiêu `planning` / `awaiting_plan_approval` / `running` sang tạm dừng, không tạo Mục tiêu mới, Planner không lập lại kế hoạch, Planner không tự góp ý. Task thường không bị ảnh hưởng. Bật lại: Mục tiêu bị dừng vì engine tự tiếp tục (chạm cầu chì thì chuyển thành dừng vì cầu chì); Mục tiêu người dùng tự dừng giữ nguyên |
| FR-138 Thông báo | ✅ (văn bản) | Web và Telegram: kế hoạch chờ duyệt, cần người, chờ nghiệm thu, tạm dừng do cầu chì hoặc engine, agent đề xuất task. Chưa có nút Duyệt kế hoạch Mục tiêu trên Telegram |
| FR-161 Trần `--max-budget-usd` theo budget Mục tiêu | ⏳ | Chưa làm |
| FR-163 Bọc dữ liệu do agent tạo | ⏳ | Làm cùng Evaluator (P12-04) |

**API mới:** `POST /api/goals/:id/pause | resume` (resume nhận `budgetUsd`), `GET /api/engine`, `POST /api/engine/stop | start`. WebSocket `engine`. `/api/state` có `engine`. Dữ liệu: cột `paused_by`, `paused_from`, `resumed_at` của `goals`; trạng thái engine lưu ở khoá `engine_stopped_at`.

### P12-02 bản 1 (2026-12-02): nhánh Mục tiêu (FR-131)

| Hạng mục | Trạng thái | Ghi chú |
|---|---|---|
| Nhánh `goal/<id>` | ✅ | Tạo từ nhánh chính khi duyệt kế hoạch, chỉ với project chế độ worktree (mode Ghi thẳng giữ như cũ, đúng D4 cho L0/L1). Có worktree riêng `data/worktrees/<project>/goal-<id>` để merge, repo chính của người dùng không bị checkout hay merge |
| Task worker rẽ từ `goal/<id>` | ✅ | Tạo worktree, Retry, đếm commit, diff đều so với `goal/<id>` (`taskBase` trong `git.ts`). Task chờ task khác chạy khi task kia đã merge, nên thấy code của nó |
| Approve → merge vào `goal/<id>` | ✅ | Cả "Approve" và "Approve & Merge" của task Mục tiêu đều merge vào nhánh Mục tiêu. Kiểm tra trước (`merge-check`) báo nhánh đích là `goal/<id>` |
| Conflict | ✅ | Lần đầu: tự chạy lại task một lần (phiên mới) trên bản mới nhất của `goal/<id>`, ghi lý do vào lịch sử review. Lần hai: task giữ Review kèm cảnh báo, Mục tiêu sang *Cần người*; xử lý xong task đó thì Mục tiêu chạy tiếp |
| Nghiệm thu (FR-137 bản đầu) | ✅ | Hộp thoại hiện số commit, file thay đổi, repo chính có merge được không. **Nghiệm thu và merge**: merge `goal/<id>` vào nhánh chính (cùng điều kiện an toàn như merge task: đúng nhánh, không có file chưa commit trùng), rồi xoá nhánh. **Nghiệm thu, giữ nhánh**: để tự merge hoặc mở PR. Chưa có Evaluator và tổng diff chi tiết (P12-04) |
| Huỷ | ✅ | Giữ nhánh `goal/<id>`, chỉ bỏ worktree |

**API:** `GET /api/goals/:id/branch`, `POST /api/goals/:id/accept` nhận `merge`. **Dữ liệu:** cột `branch` của `goals`, `goal_merge_retried` của `tasks`. **Test:** `server/src/goalBranch.test.ts` (repo git thật: tạo nhánh, merge, task sau thấy code task trước, conflict hai lần, nghiệm thu có và không merge).

**Chưa kiểm chứng với Claude thật:** độ ổn định của JSON do Planner trả về (spike E-S1); agent có thật sự gọi `propose_tasks` đúng lúc và CLI có cho gọi tool MCP trong `--allowedTools` mà không hỏi quyền không (spike E-S2). Nên chạy thử 3–5 Mục tiêu thật trước khi làm P12.
