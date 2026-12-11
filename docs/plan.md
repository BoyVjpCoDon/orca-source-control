# Plan: Orca plugin Source Control sát VS Code

Mục tiêu: plugin sidebar cho Orca giống Source Control của VS Code bản mới nhất nhất có thể: nửa trên là commit box + Staged/Changes, nửa dưới là Graph. Chạy được cả repo local lẫn repo trên SSH host (`svbantru`).

## Nguồn tham khảo

| Nguồn | URL | Commit đã đọc | Dùng để |
| --- | --- | --- | --- |
| VS Code | https://github.com/microsoft/vscode | `dd9b3dd` (2026-12-11, mới hơn 1.150.0) | Chuẩn để so; sparse checkout `extensions/git/{src,package.json,package.nls.json}`, `src/vs/workbench/contrib/scm`, `src/vs/workbench/api/browser/mainThreadSCM.ts`, `src/vs/platform/actions/common/menuService.ts` |
| rekanara Git Source Control (MIT) | https://github.com/rekanara/git-source-control-orca-plugin | `8354a93` (v0.1.0) | Code gốc để fork: nửa trên đã gần VS Code |
| VictorHMH18713 Git Graph Diff (MIT) | https://github.com/VictorHMH18713/orca-git-graph-diff | `ce154ff` | Chỉ tham khảo cách chạy git qua SSH (`src/git.ts` `buildSshArgs`/`runSshCommand`, `src/worker.ts` map host qua `orca host list`) |

Tài liệu đã rút từ VS Code (mọi dòng có file:line): [vscode-scm-changes.md](reference/vscode-scm-changes.md) (nửa trên + gap so với rekanara, thứ tự làm ở mục 4.6), [vscode-scm-graph.md](reference/vscode-scm-graph.md) (Graph: lệnh `git log`, thuật toán lane, render, menu).

## Ràng buộc Orca đã kiểm chứng

| Ràng buộc | Bằng chứng | Hệ quả |
| --- | --- | --- |
| Plugin (panel + worker) chỉ chạy trong app Orca desktop trên Mac | `orca plugin list` trên `svbantru` (Orca headless) trả `Plugin service is not available on this runtime` | Repo trên `svbantru` phải chạy git qua `ssh svbantru git ...` từ worker trên Mac |
| Không có host API mở diff editor dạng tab; `commands.run` chỉ bật/tắt sidebar | `orca skills get orca-plugin-authoring --reference references/host-api.md` (Orca 1.4.302) | Diff mặc định hiện inline trong panel (như rekanara); diff tab thử bằng custom editor (bước 6) |
| Workspace trên Orca environment (vd. `svbantru`) không có trong `workspace.list` của plugin; `workspace.readContext` chỉ trả id, không có host hay path; sự kiện `workspace.changed` gửi cho panel còn không có id | Đọc `workspace.list`/`readContext` thật và code Orca 1.4.304 | Worker tra id trong `orca worktree list --environment <tên>` để lấy path, rồi chạy git qua `ssh <tên environment>`; panel dùng cache của worker cho workspace remote (worker biết id thật) |
| Mặc định Orca đóng trang panel khi nó bị ẩn (chuyển sidebar, đóng sidebar), hiện lại thì tải từ đầu; `localStorage` của panel vẫn còn | `whenHidden` trong `references/manifest.md` (Orca 1.4.304); thử đếm số lần panel khởi động | `whenHidden: "keep"` (cần Orca ≥ 1.4.291); worker giữ status + trang Graph đầu (`scm.cached`) cho lúc Orca vẫn đóng trang; message commit đang gõ lưu vào `localStorage` |
| Panel ↔ worker mỗi response tối đa 1 MiB | Lỗi thực tế của Git Graph Diff | Phân trang mọi thứ: graph 50 commit/trang, status có giới hạn + cảnh báo |
| Không có build step là chuẩn của rekanara | `AGENTS.md` của rekanara | Giữ JS thuần, không bundle |

## Quyết định đã chốt

| Chủ đề | Quyết định | Lý do |
| --- | --- | --- |
| Hướng làm | Fork rekanara, thêm SSH + Graph + lấp gap | Nửa trên đã có gần đủ; viết mới tốn hơn |
| Lịch sử git | Copy file, commit đầu mới; giữ LICENSE ghi công rekanara, thêm notice Microsoft cho phần port | Sẽ sửa sâu, merge upstream sẽ conflict liên tục |
| Plugin id | `source-control` | Id bắt đầu bằng `orca-` bị cấm |
| Graph layout | Port `scmHistory.ts` của VS Code (khoảng 500 dòng, kèm 11 test), không dùng `graph-layout.ts` của Victor | Thuật toán Victor khác (lane có lỗ, merge tái dùng lane, 10 màu, bézier) nên nhìn khác VS Code |
| Lỗi root commit của VS Code (`scmHistory.ts:317`: commit không parent làm đứt mọi lane khác) | Sửa: đưa vòng copy lane ra ngoài `if`, thêm 1 test | Chỉ khoảng 3 dòng |
| Dòng "Uncommitted" trong Graph | Không làm; làm đủ Incoming/Outgoing Changes (chấm nét đứt) | VS Code mới nhất chỉ có kind `HEAD`/`node`/`incoming-changes`/`outgoing-changes` (`common/history.ts:87`) |
| Màu ref | Như VS Code: current `charts.blue`, upstream `charts.purple`, base `#EA5C00`, palette 5 màu cho lane | `scmHistory.ts:30-32`, `mainThreadSCM.ts:266-268` |
| Phím tắt | Phím riêng, tạm `Mod+Alt+G`; KHÔNG dùng `replaces: sidebar.sourceControl.toggle` | Vẫn cần dùng Source Control built-in song song |
| Chỗ code | Toàn bộ trên Mac (handoff từ `svbantru` ngày 2026-12-11) | Test SSH thật và vòng `dev watch --shot` chỉ có trên Mac |
| Khi VS Code có lỗi/điểm dở | Sửa nếu đơn giản; khó mà ít ảnh hưởng thì giữ nguyên như VS Code | Mục tiêu là giống VS Code bản mới nhất, không phải cải tiến nó |
| Lấy thêm từ Source Control gốc của Orca (2026-12-11) | Bấm file mở diff 2 cột trong tab (như VS Code `git.openDiffOnClick`); pane "Committed" riêng giữa Changes và Graph (file khác giữa nhánh và base, chỉ đọc); số dòng `+a -d` cho từng file | Hợp luồng làm việc của Orca (agent trên worktree/nhánh); khung VS Code vẫn là chính |
| Luật "Only change local workspaces" trong `AGENTS.md` của rekanara | Bỏ có chủ đích: plugin này phải chạy được với workspace SSH. Các luật an toàn còn lại của rekanara (không shell, không ghép lệnh từ input panel, không hard reset, force push chỉ `--force-with-lease`, git không prompt) giữ nguyên và áp cả cho đường SSH | Hỗ trợ `svbantru` là lý do chính để làm plugin này |

## Các bước

| # | Bước | Verify |
| --- | --- | --- |
| 0 | Copy code rekanara `8354a93` vào repo, đổi id/tên, thêm notice | `node --test worker/main.test.mjs` xanh; `orca plugin validate .` không lỗi/cảnh báo |
| 1 | Hàm chạy git chung local/SSH: `spawn` local, `ssh <alias>` cho repo remote (ControlMaster, quote POSIX từng tham số, không bao giờ ghép chuỗi từ input panel). Map `hostId` `ssh:…` → alias. Bỏ cắt stdout 400k ký tự im lặng (`worker/main.mjs:27,50`), thay bằng giới hạn rõ + cảnh báo "Too many changes" | Test local như cũ; chạy `orca plugin dev request . scm.status` với workspace trên `svbantru` |
| 2 | Graph: worker `graph.page` dùng đúng lệnh `git log` của VS Code (50/trang, `--topo-order`, ref qua stdin); panel port layout + render SVG, ref picker Auto/All, Incoming/Outgoing, click commit xổ file, context menu | 11 test port + test root commit xanh; `orca plugin shot` so với VS Code |
| 3 | Layout: Changes trên, Graph dưới, splitter kéo được, section thu gọn được | Ảnh `shot` |
| 4 | Gap P1: action button Commit/Publish/Sync/Continue có trạng thái disable, dropdown "mục vừa chọn thành nút chính", 1 repo thì bỏ header, sort theo path + untracked xen kẽ, View & Sort | Test worker + ảnh `shot` |
| 5 | Gap P2: context menu file, discard untracked vào Trash, cảnh báo conflict marker khi stage, label phím đúng OS, validate commit box | Test worker |
| 6 | Prototype diff tab: custom editor cho đuôi riêng (vd `.scmdiff`), worker ghi file vào `.git/scm-diff/` rồi `editor.open` | Mở được diff 2 cột trong tab cho repo local và SSH |

## Việc đầu tiên trên Mac

- Chạy `orca --version`, `orca host list --json`, `orca environment list --json` để biết `hostId` của `svbantru` và cách map sang alias SSH `svbantru`.
- Kiểm `Mod+Alt+G` không đụng phím của Orca.
- Clone lại 3 nguồn tham khảo ở trên vào thư mục tạm nếu cần đọc code.

## Tiến độ (2026-12-11)

| # | Trạng thái | Đã verify |
| --- | --- | --- |
| 0 | Xong | 6 test cũ của rekanara xanh; `orca plugin validate .` không lỗi/cảnh báo |
| 1 | Xong | Test SSH qua `ssh` giả (quote tham số có `'`, `$()`, khoảng trắng; hunk qua stdin; Trash qua `gio`); runner chạy thật tới `svbantru` (chỉ đọc: scan + `git status` ở `~/workspace`); `dev request scm.status` local trong Orca |
| 2 | Xong | 11 test layout port từ VS Code + 1 test root commit + 1 test SVG; test worker `scm.graph` (phân trang, current/upstream/merge base, filter); ảnh Orca và ảnh preview repo có merge/incoming/outgoing |
| 3 | Xong | Ảnh `shot`: Changes trên, Graph dưới, sash kéo được, header thu gọn được (lưu ở `localStorage`) |
| 4 | Xong | Ảnh `shot` 1 repo (không header, sort theo path, untracked xen kẽ) và harness nhiều repo + tree view |
| 5 | Xong | Test worker: conflict marker, Continue Merge với message trống, Trash; harness kiểm menu file/graph không lỗi JS |
| 6 | Xong (local) | `scm.openDiffTab` mở tab `.scmdiff` thật trong Orca; ảnh editor 2 cột; đường SSH chỉ có test qua `ssh` giả |

Chưa verify: một workspace SSH thật trong Orca (hiện Orca không có workspace nào trên `svbantru`, nên `scm.status` qua Orca và `editor.open` file remote chưa chạy thật).

## Chênh lệch so với VS Code

| Chỗ | VS Code | Ở đây | Lý do |
| --- | --- | --- | --- |
| Giới hạn status | `git.statusLimit` 10000 | 5000/repo | Trần 1 MiB panel ↔ worker |
| Cảnh báo "Too many changes" | Popup dưới ô message khi focus | Dòng cảnh báo cố định dưới ô message | Ô message là textarea, không có widget validation |
| Hover commit trong Graph | Hover rich (avatar, link, nút) | `title` nhiều dòng | Đơn giản; nội dung giống nhau |
| Open Changes cả commit (Incoming/Outgoing, Compare) | Multi-diff editor | Hộp thoại diff unified | Orca không có diff editor; diff 2 cột trong tab (`.scmdiff`) dùng cho từng file: Changes, Staged, Committed, file của commit trong Graph |
| Diff ngay dưới hàng file (của rekanara) | Không có | Giữ ở menu chuột phải "Show Inline Diff" | Có stage/discard từng hunk mà tab chỉ đọc không làm được |
| Open File (HEAD) | Editor chỉ đọc | Hộp thoại chỉ đọc | Không mở được nội dung ảo |
| Open Containing Folder, Reveal in Explorer View, Share ▸, kéo commit vào chat, "Outdated" badge, Graph View as Tree | Có | Không có | Không có host API / ngoài phạm vi các bước |
| File icon theme | Lấy từ icon theme đang bật qua API | Worker đọc `settings.pluginIconTheme` trong `profile-state.db` của Orca (chỉ đọc) rồi lấy SVG từ plugin icon theme đó; theme built-in của Orca (không phải plugin) thì không có icon | Host API không có hàm cho biết icon theme; Orca đổi cách lưu thì chỉ mất icon |
| Chỗ ghi file diff tab | Không cần (diff editor ảo) | `<gitdir>/scm-diff/`; linked worktree hoặc repo bao ngoài workspace thì `<workspace>/.scm-diff/` có `.gitignore` chứa `*` | `editor.open` chỉ mở file thật nằm trong workspace |
| Pane Committed, số dòng +/- | Không có | Có (lấy từ Source Control của Orca), pane riêng cùng cấp Changes/Graph; base: config `vscode-merge-base` → reflog → `<remote>/HEAD` → `main`/`master` local; base có bản remote/local cùng tên (`main` ↔ `origin/main`) thì lấy bản cho merge base gần HEAD hơn (nhánh đã rebase lên `origin/main` không lẫn commit của PR khác); untracked chỉ đếm 200 file đầu | Quyết định 2026-12-11 ở trên |
| Graph Auto | Nhánh hiện tại + upstream + base (base chỉ là remote branch) | Nhánh hiện tại + upstream + base dùng chung với pane Committed (kể cả `main`/`master` local khi không có remote) + bản remote/local còn lại của base | Quyết định 2026-12-11: Graph và Committed so cùng một base, thấy cả hai phía local/remote của nó |
| Discard untracked vào Trash | `workspace.fs` trash | macOS 15 `/usr/bin/trash`, SSH `gio trash`; không có thì xoá hẳn và nói rõ trong hộp thoại | Không có API trash trong worker |
| Smart commit Yes / Always / Never, rebase-message validation | Có | Giữ hộp thoại một nút của rekanara; chưa có validation rebase | Không nằm trong bước 4-5 |
| Thêm của rekanara | Không có | Giữ: Clone, lọc repo, Collapse/Expand ở chế độ nhiều repo; banner Abort merge/rebase; hunk stage/discard trong diff inline; File History, Blame, Copy Relative Path (đã bỏ Generate Commit Message: `agent.launch` hay rơi prompt mà không báo; bảo agent commit ngay trong session thì hiệu quả hơn) | Không cản giao diện VS Code, bỏ thì mất chức năng |
