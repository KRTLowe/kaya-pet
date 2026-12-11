# Kaya Pet

![Kaya 桌面宠物 · 四种姿态](docs/showcase.png)

Windows 桌面宠物 + MQTT 聊天客户端。透明贴图角色常驻桌面顶部，快捷键唤出输入框，直接把消息送到 DSH 智能体会话。

渲染引擎来自 [KomaRig](https://github.com/haskaomni/koma-rig)（MIT）：WebGL 网格形变 + 弹簧物理，不依赖 Live2D / Cubism SDK。

## 功能

- 透明、无边框、总在最前、跳过任务栏
- 角色：呼吸、眨眼（8–16 秒随机）、头发与身体弹簧物理
- 鼠标跟随：眼睛与头部朝向系统光标
- 随机小动作：打招呼 / 歪头 Wink / 傲娇撇头 / 好奇张望 / 小跳 / 点头 / 微风拂发
- 透明区域自动穿透，鼠标可正常操作下层窗口
- 托盘菜单：发消息 / 设置 / 显示隐藏 / 退出
- 全局快捷键 `Ctrl+Alt+K` 屏幕正中唤出输入框
- 会话切换：左栏显示会话 ID 与本地缓存，点击「激活」切换目标
- 让对端智能体开新会话（spawn），客户端自动登记并激活
- 收到消息自动回 `accepted` 回执，发送方不会再误判为投递失败
- 气泡样式沿用 kaya-beam：深色半透明 + 毛玻璃 + 小尾巴，**支持 Markdown**（代码块、列表、引用、表格、链接）
- 气泡出现时窗口自动向上加高，角色位置不动；链接用系统浏览器打开

## 交互

| 操作 | 效果 |
|---|---|
| 单击角色 | 打开快速输入框 |
| 拖动角色 | 移动窗口 |
| 右键角色 | 打开设置窗口 |
| `Ctrl+Alt+K` | 屏幕正中唤出输入框 |
| `Esc` | 隐藏输入框 |
| 双击托盘图标 | 打开输入框 |
| 托盘右键 | 菜单 |

## 首次配置

托盘右键 → 设置… → 「设置」标签：

```
Broker        mqtts://<你的 broker>:8883
用户名         MQTT 账号
密码           MQTT 密码
本机节点 ID    windows-client
本机别名       owner
默认目标节点   <DSH 节点 ID>
默认目标别名   <目标智能体别名>
```

保存后自动重连。配置落在 `%APPDATA%\com.kalos.kaya.pet\config.json`。

## 协议

消息遵守 dsh-mqtt-bridge 的三级 ID 约定：**进程 → 会话 → 消息**。

| 层 | 字段 | 客户端取值 |
|---|---|---|
| 进程 | `from.node` | 本机节点 ID（默认 `windows-client`） |
| 会话 | `from.session` | 每个对话一个 UUID，首次使用时生成并持久化到 `client-sessions.json` |
| 消息 | `id` / `correlationId` | 每条消息一个 UUID |

回复地址用会话层：`replyTo = dsh/v1/<本机节点>/inbox/session:<客户端会话ID>`，
所以对端回消息时能回到发起对话的那个窗口，而不是笼统的节点收件箱。


消息体是 DSH [dsh-mqtt-bridge](https://github.com/KRTLowe/dsh-mqtt-bridge) 的信封格式：

```
发布  dsh/v1/<目标节点>/inbox/<别名>          普通消息
     dsh/v1/<目标节点>/inbox/session:<会话ID>  指定会话
     dsh/v1/<目标节点>/spawn                  请求开新会话
订阅  dsh/v1/<本机节点>/inbox/#
     dsh/v1/<本机节点>/receipt/#
```

信封示例：

```json
{
  "v": 1, "id": "<uuid>", "type": "prompt", "intent": "send",
  "from": { "node": "windows-client", "alias": "owner" },
  "to":   { "kind": "alias", "node": "node-a", "name": "kaya" },
  "expectReply": true,
  "replyTo": "dsh/v1/windows-client/inbox/owner",
  "correlationId": "<uuid>",
  "hops": 1, "maxHops": 3,
  "body": { "text": "你好" }
}
```

## 构建

需要 Node 20+、Rust stable。交叉编译到 Windows（Linux 主机）：

```bash
cd app
pnpm install
pnpm build
cd src-tauri
cargo install cargo-xwin
cargo xwin build --release --features custom-protocol --target x86_64-pc-windows-msvc
```

产物：`app/src-tauri/target/x86_64-pc-windows-msvc/release/kaya-pet.exe`

> `--features custom-protocol` 不能省：否则 Tauri 按开发模式去连 `localhost:5173`，exe 会显示「无法访问此页面」。

在 Windows 上直接 `cargo build --release --features custom-protocol` 也可以。

## 目录

```
app/
├── index.html  quick.html  sessions.html   三个窗口
├── src/
│   ├── main.ts          角色窗口：渲染、跟随、穿透、拖拽
│   ├── quick.ts         快速输入框
│   ├── sessions.ts      会话记录 / 切换 / 设置
│   ├── engine/          KomaRig 引擎（MIT）
│   └── types/           类型定义
├── public/kaya/         rig.model.json + 10 层 RGBA 部件
└── src-tauri/
    └── src/main.rs      MQTT、托盘、全局快捷键、窗口控制
```

## 致谢

- [KomaRig](https://github.com/haskaomni/koma-rig) — 2D 拆件与实时绑骨引擎（MIT）
- [Tauri](https://tauri.app/) — 跨平台应用框架
- [rumqttc](https://github.com/bytebeamio/rumqtt) — Rust MQTT 客户端
