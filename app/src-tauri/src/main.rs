#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS, Transport};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, State};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    broker_url: String,
    username: String,
    password: String,
    node_id: String,
    alias: String,
    target_node: String,
    target_alias: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            broker_url: "mqtts://mqtt.example.com:8883".into(),
            username: "windows-client".into(),
            password: String::new(),
            node_id: "windows-client".into(),
            alias: "owner".into(),
            target_node: "node-a".into(),
            target_alias: "kaya".into(),
        }
    }
}

struct AppState {
    config: Mutex<Config>,
    client: Mutex<Option<AsyncClient>>,
    /// 客户端自己的会话 ID（三级 ID 里的「会话」层），每个对话一个，持久化。
    client_session: Mutex<String>,
    /// 最近一次 spawn 结果，供前端轮询兜底（事件可能被窗口节流错过）。
    last_spawn: Mutex<Option<SpawnPayload>>,
    /// 最近一次 MQTT 状态，供窗口打开时补查（事件只在连上那一刻发一次，后来打开的窗口收不到）。
    last_status: Mutex<StatusPayload>,
}

static GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Serialize)]
struct SpawnPayload {
    session_id: String,
    alias: String,
    address: String,
}

#[derive(Clone, Serialize)]
struct StatusPayload {
    state: String,
    detail: String,
}

impl Default for StatusPayload {
    fn default() -> Self {
        Self { state: "unknown".into(), detail: String::new() }
    }
}

#[derive(Clone, Serialize)]
struct MessagePayload {
    text: String,
    from: String,
    session: String,
    topic: String,
}

fn client_session_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("client-sessions.json"))
}

fn load_client_session(app: &tauri::AppHandle) -> String {
    if let Ok(path) = client_session_path(app) {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(id) = v["sessionId"].as_str() {
                    if !id.is_empty() {
                        return id.to_string();
                    }
                }
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let _ = std::fs::write(&path, serde_json::json!({ "sessionId": id }).to_string());
        return id;
    }
    uuid::Uuid::new_v4().to_string()
}

fn window_state_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("window.json"))
}

/// 记住主窗口的「左下角锚点」（x + 底边），气泡把窗口加高时锚点不变。
fn save_window_anchor(app: &tauri::AppHandle, window: &tauri::Window) {
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else { return };
    let Ok(path) = window_state_path(app) else { return };
    let value = serde_json::json!({ "x": pos.x, "bottom": pos.y + size.height as i32 });
    let _ = std::fs::write(path, value.to_string());
}

fn restore_window_anchor(app: &tauri::AppHandle) {
    let Ok(path) = window_state_path(app) else { return };
    let Ok(raw) = std::fs::read_to_string(path) else { return };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else { return };
    let (Some(x), Some(bottom)) = (value["x"].as_i64(), value["bottom"].as_i64()) else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    let Ok(size) = window.outer_size() else { return };
    let y = bottom - size.height as i64;
    let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
}

fn config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn get_config(state: State<'_, AppState>) -> Config {
    state.config.lock().unwrap().clone()
}

#[tauri::command]
fn save_config(app: tauri::AppHandle, state: State<'_, AppState>, config: Config) -> Result<(), String> {
    let path = config_path(&app)?;
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    *state.config.lock().unwrap() = config.clone();
    spawn_mqtt(app, config);
    Ok(())
}

#[tauri::command]
fn connect(app: tauri::AppHandle, state: State<'_, AppState>) {
    let cfg = state.config.lock().unwrap().clone();
    spawn_mqtt(app, cfg);
}

#[tauri::command]
async fn send_message(
    state: State<'_, AppState>,
    text: String,
    node: Option<String>,
    session_id: Option<String>,
    alias: Option<String>,
    client_session: Option<String>,
) -> Result<String, String> {
    let cfg = state.config.lock().unwrap().clone();
    let from_session = client_session
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| state.client_session.lock().unwrap().clone());
    let client = {
        let guard = state.client.lock().unwrap();
        guard.clone().ok_or_else(|| "MQTT 尚未连接".to_string())?
    };
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let node = node.filter(|v| !v.is_empty()).unwrap_or_else(|| cfg.target_node.clone());
    let (topic, to) = if let Some(sid) = session_id.filter(|v| !v.is_empty()) {
        (
            format!("dsh/v1/{}/inbox/session:{}", node, sid),
            serde_json::json!({ "kind": "session", "node": node, "sessionId": sid }),
        )
    } else {
        let alias = alias.filter(|v| !v.is_empty()).unwrap_or_else(|| cfg.target_alias.clone());
        (
            format!("dsh/v1/{}/inbox/{}", node, alias),
            serde_json::json!({ "kind": "alias", "node": node, "name": alias }),
        )
    };
    let payload = serde_json::json!({
        "v": 1,
        "id": id,
        "ts": now,
        "type": "prompt",
        "intent": "send",
        "from": { "node": cfg.node_id, "session": from_session, "alias": cfg.alias },
        "to": to,
        "expectReply": false,
        "replyTo": format!("dsh/v1/{}/inbox/session:{}", cfg.node_id, from_session),
        "correlationId": id,
        "hops": 1,
        "maxHops": 3,
        "body": { "text": text }
    });
    client
        .publish(topic, QoS::AtLeastOnce, false, payload.to_string())
        .await
        .map_err(|e| e.to_string())?;
    Ok(id)
}

/// 返回系统光标相对窗口中心的归一化坐标（-1..1），供桌面宠物视线跟随。
#[tauri::command]
fn cursor_relative(window: tauri::Window) -> Result<(f64, f64), String> {
    let pos = window.cursor_position().map_err(|e| e.to_string())?;
    let wpos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let half_w = (size.width as f64 / 2.0).max(1.0);
    let half_h = (size.height as f64 / 2.0).max(1.0);
    let cx = wpos.x as f64 + half_w;
    let cy = wpos.y as f64 + half_h;
    Ok((
        ((pos.x - cx) / half_w).clamp(-1.5, 1.5),
        ((pos.y - cy) / half_h).clamp(-1.5, 1.5),
    ))
}

/// 让对端进程开一个新会话（spawn），新会话创建后用别名寻址。
#[tauri::command]
async fn spawn_session(
    state: State<'_, AppState>,
    node: String,
    task: String,
    alias: Option<String>,
    client_session: Option<String>,
) -> Result<String, String> {
    let cfg = state.config.lock().unwrap().clone();
    let from_session = client_session
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| state.client_session.lock().unwrap().clone());
    let client = {
        let guard = state.client.lock().unwrap();
        guard.clone().ok_or_else(|| "MQTT 尚未连接".to_string())?
    };
    let node = if node.trim().is_empty() { cfg.target_node.clone() } else { node };
    let id = uuid::Uuid::new_v4().to_string();
    let payload = serde_json::json!({
        "v": 1,
        "id": id,
        "ts": chrono::Utc::now().to_rfc3339(),
        "type": "spawn",
        "intent": "spawn",
        "from": { "node": cfg.node_id, "session": from_session, "alias": cfg.alias },
        "to": { "kind": "node", "node": node },
        "expectReply": false,
        "replyTo": format!("dsh/v1/{}/inbox/session:{}", cfg.node_id, from_session),
        "correlationId": id,
        "hops": 1,
        "maxHops": 3,
        "body": {
            "text": task,
            "alias": alias.unwrap_or_else(|| format!("chat-{}", &id[..8]))
        }
    });
    client
        .publish(format!("dsh/v1/{}/spawn", node), QoS::AtLeastOnce, false, payload.to_string())
        .await
        .map_err(|e| e.to_string())?;
    Ok(id)
}

/// 取走最近一次 spawn 结果（返一次后清空），供前端轮询兜底。
#[tauri::command]
fn take_spawn_result(state: State<'_, AppState>) -> Option<SpawnPayload> {
    state.last_spawn.lock().unwrap().take()
}

/// 用系统默认浏览器打开链接（避免 WebView 内部导航）。
/// 查询当前 MQTT 状态（窗口打开时补一次，避免只依赖事件错过）。
#[tauri::command]
fn mqtt_state(state: State<'_, AppState>) -> StatusPayload {
    let mut st = state.last_status.lock().unwrap().clone();
    // 从未连过（或还没走到状态机）时，给出更准确的提示
    if st.state == "unknown" {
        let started = state.client.lock().unwrap().is_some();
        st.state = if started { "connecting".into() } else { "idle".into() };
        st.detail = if started { "连接中…".into() } else { "尚未启动连接".into() };
    }
    st
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let ok = trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("tel:");
    if !ok {
        return Err(format!("unsupported url: {trimmed}"));
    }
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", trimmed]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(trimmed);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(trimmed);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 调整主窗口高度，并保持底边不动（气泡出现时向上长）。
#[tauri::command]
fn set_window_height(window: tauri::Window, height: f64) -> Result<(), String> {
    if !(120.0..1200.0).contains(&height) {
        return Err(format!("invalid height {height}"));
    }
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let current = window.outer_size().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let new_h_phys = (height * scale).round() as i64;
    let delta = current.height as i64 - new_h_phys;
    window
        .set_size(tauri::LogicalSize::new(280.0, height))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::PhysicalPosition::new(pos.x, pos.y + delta as i32))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn set_click_through(window: tauri::Window, ignore: bool) -> Result<(), String> {
    window.set_ignore_cursor_events(ignore).map_err(|e| e.to_string())
}

#[tauri::command]
fn show_quick(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("quick") {
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn show_settings(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("sessions") {
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let _ = app.emit("open-settings", ());
}

#[tauri::command]
fn show_sessions(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("sessions") {
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn hide_window(app: tauri::AppHandle, label: String) {
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.hide();
    }
}

#[tauri::command]
fn set_always_on_top(window: tauri::Window, on: bool) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

/// 记录并广播 MQTT 状态；后开的窗口靠 `mqtt_state` 命令补查。
fn emit_status(app: &tauri::AppHandle, state: &str, detail: &str) {
    let payload = StatusPayload { state: state.to_string(), detail: detail.to_string() };
    if let Some(st) = app.try_state::<AppState>() {
        *st.last_status.lock().unwrap() = payload.clone();
    }
    let _ = app.emit("mqtt-status", payload);
}

fn spawn_mqtt(app: tauri::AppHandle, cfg: Config) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        // 断开旧连接（先取出，避免 MutexGuard 跨 await）
        let old = { app.state::<AppState>().client.lock().unwrap().take() };
        if let Some(old) = old {
            let _ = old.disconnect().await;
        }
        emit_status(&app, "connecting", "正在连接…");

        let (host, port, tls) = match parse_broker(&cfg.broker_url) {
            Ok(v) => v,
            Err(e) => {
                emit_status(&app, "error", &e);
                return;
            }
        };
        let mut opts = MqttOptions::new(format!("kaya-pet-{}", cfg.node_id), host, port);
        opts.set_keep_alive(Duration::from_secs(30));
        opts.set_clean_session(false);
        if !cfg.username.is_empty() {
            opts.set_credentials(cfg.username.clone(), cfg.password.clone());
        }
        if tls {
            opts.set_transport(Transport::tls_with_default_config());
        }

        let (client, mut eventloop) = AsyncClient::new(opts, 64);
        let node = cfg.node_id.clone();
        if let Err(e) = client.subscribe(format!("dsh/v1/{node}/inbox/#"), QoS::AtLeastOnce).await {
            emit_status(&app, "error", &e.to_string());
            return;
        }
        let _ = client.subscribe(format!("dsh/v1/{node}/receipt/#"), QoS::AtLeastOnce).await;
        let receipt_client = client.clone();
        *app.state::<AppState>().client.lock().unwrap() = Some(client);
        let self_node = cfg.node_id.clone();
        let self_alias = cfg.alias.clone();

        loop {
            if GENERATION.load(Ordering::SeqCst) != generation {
                break;
            }
            match eventloop.poll().await {
                Ok(Event::Incoming(Packet::ConnAck(_))) => {
                    emit_status(&app, "connected", "已连接");
                }
                Ok(Event::Incoming(Packet::Publish(p))) => {
                    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&p.payload) else { continue };
                    let ty = value["type"].as_str().unwrap_or("");
                    let msg_id = value["id"].as_str().unwrap_or("").to_string();
                    let from_node = value["from"]["node"].as_str().unwrap_or("").to_string();

                    if ty == "answer" || ty == "prompt" {
                        let text = value["body"]["text"].as_str().unwrap_or("").to_string();

                        // spawn 的回执：body 是 JSON，不进聊天记录
                        let is_spawn = ty == "answer"
                            && serde_json::from_str::<serde_json::Value>(&text)
                                .map(|inner| inner["kind"].as_str() == Some("spawn"))
                                .unwrap_or(false);
                        if is_spawn {
                            if let Ok(inner) = serde_json::from_str::<serde_json::Value>(&text) {
                                let payload = SpawnPayload {
                                    session_id: inner["sessionId"].as_str().unwrap_or("").to_string(),
                                    alias: inner["alias"].as_str().unwrap_or("").to_string(),
                                    address: inner["address"].as_str().unwrap_or("").to_string(),
                                };
                                *app.state::<AppState>().last_spawn.lock().unwrap() = Some(payload.clone());
                                let _ = app.emit("mqtt-spawn", payload);
                            }
                        } else if !text.is_empty() {
                            let session = value["from"]["session"].as_str().unwrap_or("").to_string();
                            let _ = app.emit("mqtt-message", MessagePayload {
                                text: text.clone(), from: from_node.clone(), session, topic: p.topic.clone(),
                            });
                        }

                        // 收到即回执：让对端知道这条已经到了客户端
                        if !from_node.is_empty() && !msg_id.is_empty() {
                            let body = serde_json::json!({
                                "status": "accepted",
                                "msgId": msg_id,
                                "node": self_node,
                                "via": "desktop-client",
                                "receivedAt": chrono::Utc::now().to_rfc3339(),
                            });
                            let receipt = serde_json::json!({
                                "v": 1,
                                "id": uuid::Uuid::new_v4().to_string(),
                                "ts": chrono::Utc::now().to_rfc3339(),
                                "type": "receipt",
                                "from": { "node": self_node, "alias": self_alias },
                                "to": { "kind": "receipt", "node": from_node },
                                "correlationId": value["id"],
                                "body": { "text": body.to_string() }
                            });
                            let _ = receipt_client
                                .publish(
                                    format!("dsh/v1/{}/receipt/{}", from_node, msg_id),
                                    QoS::AtLeastOnce,
                                    false,
                                    receipt.to_string(),
                                )
                                .await;
                        }
                    } else if ty == "receipt" {
                        let status = serde_json::from_str::<serde_json::Value>(
                            value["body"]["text"].as_str().unwrap_or("{}"),
                        )
                        .map(|b| b["status"].as_str().unwrap_or("").to_string())
                        .unwrap_or_default();
                        emit_status(&app, "receipt", &status);
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    if GENERATION.load(Ordering::SeqCst) != generation {
                        break;
                    }
                    emit_status(&app, "error", &e.to_string());
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        }
    });
}

fn parse_broker(url: &str) -> Result<(String, u16, bool), String> {
    let url = url.trim();
    let (scheme, rest) = if let Some(r) = url.strip_prefix("mqtts://") {
        ("mqtts", r)
    } else if let Some(r) = url.strip_prefix("mqtt://") {
        ("mqtt", r)
    } else {
        ("mqtts", url)
    };
    let rest = rest.split('/').next().unwrap_or(rest);
    let (host, port) = match rest.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().map_err(|_| format!("无效端口: {p}"))?),
        None => (rest.to_string(), if scheme == "mqtts" { 8883 } else { 1883 }),
    };
    if host.is_empty() {
        return Err("Broker 地址为空".into());
    }
    Ok((host, port, scheme == "mqtts"))
}

fn main() {
    let quick_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyK);
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if let Some(win) = app.get_webview_window("quick") {
                            let _ = win.center();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            // 快捷键被占用时不阻止应用启动
            let _ = app.global_shortcut().register(quick_shortcut);

            // 托盘：右键菜单里改设置，不再挤在透明窗口上
            let send_item = MenuItem::with_id(app, "send", "发消息 (Ctrl+Alt+K)", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "设置…", true, None::<&str>)?;
            let toggle_item = MenuItem::with_id(app, "toggle", "显示 / 隐藏 Kaya", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&send_item, &settings_item, &toggle_item, &quit_item])?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            TrayIconBuilder::with_id("kaya-tray")
                .icon(tray_icon)
                .tooltip("Kaya")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "send" => {
                        if let Some(win) = app.get_webview_window("quick") {
                            let _ = win.center();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "settings" => {
                        if let Some(win) = app.get_webview_window("sessions") {
                            let _ = win.center();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = app.emit("open-settings", ());
                    }
                    "toggle" => {
                        if let Some(win) = app.get_webview_window("main") {
                            if win.is_visible().unwrap_or(true) {
                                let _ = win.hide();
                            } else {
                                let _ = win.show();
                            }
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("quick") {
                            let _ = win.center();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                })
                .build(app)?;
            let path = config_path(app.handle())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let cfg = std::fs::read_to_string(&path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Config>(&raw).ok())
                .unwrap_or_default();
            let client_session = load_client_session(app.handle());
            app.manage(AppState {
                config: Mutex::new(cfg),
                client: Mutex::new(None),
                client_session: Mutex::new(client_session),
                last_spawn: Mutex::new(None),
                last_status: Mutex::new(StatusPayload::default()),
            });
            restore_window_anchor(app.handle());
            Ok(())
        })
        // 关闭窗口时只隐藏，销毁后就没法再打开了（设置页二次点击打不开的根因）。
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Moved(_) => {
                    if window.label() == "main" {
                        save_window_anchor(window.app_handle(), window);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![get_config, save_config, connect, send_message, show_sessions, hide_window, set_always_on_top, cursor_relative, open_url, mqtt_state, set_window_height, take_spawn_result, set_click_through, show_quick, show_settings, spawn_session])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
