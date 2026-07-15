# BitBrowser Facebook Bulk Upload Console

本地可视化控制台，用比特浏览器 Local API 接管已登录 Facebook 的浏览器窗口，直接进入公共主页 `bulk_upload_composer` 批量上传 Reels。脚本只负责上传、填写描述、等待上传完成并停在发布页，不会点击发布按钮。

## 当前评估

- 本机比特浏览器 Local API 可用：`POST http://127.0.0.1:54345/browser/list` 能列出窗口配置，`POST /browser/open` 能返回 CDP `ws` 地址、调试端口和 chromedriver 路径。
- 比特浏览器应用包内存在 RPA 资源：`agentHtml/js/rpa.js` 会触发 `automa:execute-workflow`，依赖 `workflowId` 和 `sessionId` 参数。但目前没有发现公开的 Local API 流程导入接口，第一版不走内置 RPA。
- 推荐第一版路线：Local API + Playwright CDP。原因是可控、可记录、能明确在安全验证时暂停，并且不会触碰发布按钮。

## 启动

启动可视化界面：

```bash
npm run ui
```

打开：

`http://127.0.0.1:8787`

## 推荐流程

1. 打开比特浏览器，并确认目标 Facebook 账号窗口已经登录。
2. 在控制台点右上角刷新，读取比特浏览器窗口。
3. 选择一个比特浏览器窗口。
4. 填入 Facebook 公共主页地址，地址里必须有 `asset_id`。内容页或上传页都可以，系统会统一转成：

   `https://business.facebook.com/latest/bulk_upload_composer?asset_id=主页ID`

5. 填 MP4 视频目录、Reels 描述、最多视频数。
6. 点“保存主页”，把这个主页绑定到当前比特浏览器账号。
7. 在“已保存账号 / 公共主页”里点某个主页的“运行”。
8. 自动上传完成后，页面会停在 Facebook 发布页。你人工检查并点击发布。
9. 发布完成后回到控制台点“我已人工发布，继续”。

## 本地数据

控制台会创建本地 SQLite 数据库：

`data/facebook-upload.db`

里面保存：

- 比特浏览器账号窗口。
- 每个账号绑定的 Facebook 公共主页。
- 主页状态：可用、停用、无权限、需验证、异常。
- 每次上传任务。
- 已选择、等待人工发布、已人工确认发布的视频记录。

如果某个账号或主页不能用了，可以在界面里停用。下次从保存列表运行时会自动跳过停用、验证、无权限等状态。

## 输出

- `logs/run-*.jsonl`：结构化运行日志。
- `screenshots/*.png`：失败或暂停时截图。
- `processed-videos.json`：已选择并上传到发布页等待人工确认的视频记录。

## 安全边界

脚本遇到登录、验证码、checkpoint、账号检查、身份验证、二步验证等提示会立即暂停、截图、写日志，不尝试绕过。

脚本不会点击 Publish/发布/立即发布/Schedule/排期等按钮。
