<div align="center">
  <img src="./web/icon.png" alt="" width="72" height="72">
  <h1>漫游终端 RoamDeck</h1>
  <p><strong>用手机浏览器接手电脑上的 Codex 任务</strong></p>
  <p>出门也能看进度、回答提问、补充要求。无需安装手机应用，也不用串流桌面。</p>
  <a href="https://github.com/TizzureOne/RoamDeck/releases/latest"><img src="./docs/readme/windows.svg" alt="下载 Windows x64 版" width="216" height="44"></a>
  <p>
    <a href="#第一次连接">快速上手</a> ·
    <a href="#出门前的两项检查">外出使用</a> ·
    <a href="./docs/手机点选与直连.md">手机指南</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="./docs/readme/phone.webp">
    <img src="./docs/readme/overview.webp" alt="RoamDeck 示例。电脑上 Codex 已共享，手机正在跟进菜单修复。输入框可选排队或引导。" width="990">
  </picture>
</p>

图里，Codex 正在修手机菜单。你有两种方式补充要求。

- **引导**　发一句「保留滑动手势」，让 Codex 在这次修改中就考虑这条要求。
- **排队**　发一句「再测一下横屏」，等这轮结束再做。想提前处理，也可以点队列里的「引导」。

## 第一次连接

先让手机和电脑连到同一个家庭网络。电脑可以插网线，手机连 Wi-Fi。局域网连接无需公网地址或域名，**HTTP 传输未加密，请只在可信网络使用**。

1. **在电脑上安装。** 登录 Codex Desktop，确认已安装 Microsoft Edge WebView2。下载 [v0.25.0 安装包（Windows x64）](https://github.com/TizzureOne/RoamDeck/releases/download/v0.25.0/RoamDeck-v0.25.0-Setup-x64.exe)，安装后从开始菜单打开「漫游终端」。
2. **开启局域网。** 首次使用选「同一 Wi-Fi 下使用」，再点「开启局域网」。跳过了欢迎页？从首页「其他连接方式」进入即可。
3. **用手机扫码。** 在浏览器打开电脑显示的地址，输入 **8 位临时配对码**。看到项目和会话列表，就连上了。

> [!TIP]
> 如果手机打不开网页，展开电脑端的「手机打不开网页？管理局域网防火墙」，核对当前网卡后点「允许专用网络访问」。[查看局域网排查步骤](docs/连接与使用.md#在家用局域网访问)

## 出门前的两项检查

### 手机离开 Wi-Fi 后能连上吗？

电脑和手机网络都支持 IPv6、家里允许 IPv6 入站时，可选 **IPv6 直连**。准备一个专用动态域名，按[直连设置指南](docs/连接与使用.md#出门用安卓浏览器访问电脑)配置 HTTPS。连接时无需占用手机 VPN。

电脑点「扫码连接」，手机输入 **10 位一次性授权码**。在自己的手机上可勾选「信任此浏览器 30 天」，收藏网址。出门前让电脑保持唤醒，**关掉手机 Wi-Fi，用移动网络打开一次书签**。

### 手机能引导电脑发起的任务吗？

看漫游终端首页的 **Codex Desktop** 一行。只想查看进度、管理会话或排队，照常从官方图标启动就够了。

想在外面引导电脑发起的任务，先等当前任务结束，从 Windows 托盘退出 Codex。在漫游终端点 **共享启动**，看到 **已共享** 后再发起任务。原来的会话可以继续用。手机输入框旁出现「引导」时，就能补充本轮要求。

[两种启动方式的区别](docs/手机与桌面功能对照.md) · [消息还在排队怎么办](docs/手机点选与直连.md#消息还在排队) · [其他连接方式](docs/连接与使用.md#可选的-ngrok-转发)

## 在手机上接手工作

| 想做什么 | 在哪里操作 |
| --- | --- |
| [查找会话](docs/screenshots/overview.png) | 按项目或最近使用查找，也能粘贴 Codex 会话链接。点「…」可改名、查找消息或复制链接。 |
| [新建会话](docs/手机点选与直连.md#从手机新建会话) | 点「新建」，选项目、模型、思考强度和速度，附上手机里的截图或文件。 |
| [回答提问](docs/手机点选与直连.md#在手机上点选) | 从「待处理」打开标有「可回答」的题目，点选或补充文字。 |
| [预览文件](docs/手机点选与直连.md#在手机上预览文档) | 点开图片、Markdown 或静态 HTML 报告。省流量模式下，移动网络和未知网络只在点按时加载图片。 |

**命令审批默认关闭。** 只需看进度时，可给浏览器「仅查看会话」权限。需要审批时，在电脑的「已授权浏览器」中为指定的可收发浏览器单独开启，手机上仍要逐条确认。Windows 管理员弹窗仍需在电脑处理。[管理信任与撤销授权](docs/手机点选与直连.md#信任退出和撤销)

## 安装与更新

手机入口开启或有共享后台、托管任务时，关闭窗口会收至系统托盘。再次打开漫游终端即可唤回窗口。

- **首次安装**　安装器和应用没有 Windows 代码签名。请从[正式发布页](https://github.com/TizzureOne/RoamDeck/releases/latest)下载，并核对该版本的 SHA-256。安装和升级不会自动开启公网入口或修改防火墙。
- **后续更新**　v0.24.x 及更早版本需先手动升级一次。从 v0.25.0 起，点左下角版本号即可检查更新。程序会验证更新清单的 Ed25519 签名和安装包的 SHA-256。可以先下载，等任务结束、退出共享 Codex 并停止连接后，再点「退出并安装」。
- **下载慢或失败**　在「更新设置与代理」选择跟随系统、直连或手动 HTTP 代理。代理只影响更新。也可开启启动时检查，安装前仍由你确认。

<details>
<summary><strong>开发、测试与项目结构</strong></summary>

[构建 Windows 安装版](docs/开发与测试.md#构建-windows-安装版) · [运行测试](docs/开发与测试.md#基础检查) · [产品规格](spec.md) · [手机提问工具](docs/手机提问工具.md)

| 目录 | 内容 |
| --- | --- |
| [desktop/src-tauri](desktop/src-tauri/) · [desktop/ui](desktop/ui/) | Tauri 2 窗口、系统托盘、单实例与桌面界面 |
| [desktop](desktop/) | Python 本机服务、设备授权、HTTPS 直连、动态域名和应用更新 |
| [web](web/) | 手机网页、附件预览与通知 |
| [mobile.py](mobile.py) · [native.py](native.py) | 手机请求、Codex 会话、消息队列与引导 |
| [deploy](deploy/) · [tests](tests/) | 安装器、发布工具和回归测试 |

第三方许可　[认证模块](vendor/LICENSE-codex-mobile-bridge) · [思源黑体](vendor/LICENSE-Source-Han-Sans)

</details>

[反馈问题](https://github.com/TizzureOne/RoamDeck/issues) · [连接手册](docs/连接与使用.md) · [版本记录](docs/版本与验收.md) · [升级与回退](docs/手机点选与直连.md#本机启动和回退)

分享时请发送项目或发布页链接。公开反馈前，请遮住截图中的个人网址、配对码、令牌和私密会话内容。
