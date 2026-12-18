#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{collections::HashMap, io::{BufRead, BufReader, Write}, process::{Child, ChildStdin, Command, Stdio}, sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex}, time::{Duration, Instant}};
use tauri::{Emitter, Manager, menu::{Menu, MenuItem}, tray::{TrayIconBuilder, TrayIconEvent, MouseButtonState, MouseButton}, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{oneshot, Notify};

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendStatus {
    state: String,
    attempt: u32,
    reason: Option<String>,
}

struct LiveBroker {
    generation: u64,
    input: Mutex<ChildStdin>,
    child: Mutex<Child>,
    started_at: Instant,
}

struct BrokerState {
    live: Option<Arc<LiveBroker>>,
    status: BackendStatus,
    shutting_down: bool,
    restart_times: Vec<Instant>,
    restarting: bool,
    next_generation: u64,
}

struct Broker {
    app: tauri::AppHandle,
    state: Mutex<BrokerState>,
    pending: Mutex<HashMap<u64, (u64, oneshot::Sender<Result<Value, String>>)>>,
    ready_notify: Notify,
    next: AtomicU64,
}

#[derive(Default)]
struct SupervisorControl(Mutex<Option<Value>>);

fn supervisor_control(app: &tauri::AppHandle, action: &str, name: &str) -> Result<Value, String> {
    use std::net::{TcpStream, SocketAddr};
    use std::time::Duration;
    if !["stop", "resume"].contains(&action) || name.is_empty() { return Err("Invalid MCP control".into()); }
    let state = app.state::<SupervisorControl>();
    let info = state.0.lock().map_err(|_| "Supervisor unavailable")?.clone().ok_or("MCP supervisor has not started")?;
    let port = info["port"].as_u64().ok_or("Invalid supervisor port")? as u16;
    let address = SocketAddr::from(([127,0,0,1], port));
    let mut socket = TcpStream::connect_timeout(&address, Duration::from_secs(3)).map_err(|_| "MCP supervisor disconnected")?;
    socket.set_read_timeout(Some(Duration::from_secs(5))).map_err(|_| "Supervisor read failed")?;
    socket.set_write_timeout(Some(Duration::from_secs(3))).map_err(|_| "Supervisor write failed")?;
    writeln!(socket, "{}", json!({"token":info["token"],"action":action,"name":name})).map_err(|_| "Supervisor write failed")?;
    let mut text=String::new();
    BufReader::new(socket).read_line(&mut text).map_err(|_| "Supervisor control timed out")?;
    let result:Value=serde_json::from_str(&text).map_err(|_| "Invalid supervisor response")?;
    if let Some(error)=result["error"].as_str(){return Err(error.into());}
    let _=app.emit("manager:updated", Value::Null);
    if let Some(broker)=app.try_state::<Arc<Broker>>() { let broker=broker.inner().clone(); tauri::async_runtime::spawn(async move { let _=broker.request("mcp:runtimeRefresh", Value::Null).await; }); }
    Ok(result)
}
#[tauri::command]
async fn mcp_control(app: tauri::AppHandle, action: String, name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || supervisor_control(&app, &action, &name)).await.map_err(|e|e.to_string())?
}

/// The tray lists the quotas pinned on the Overview, in pinned order. The broker
/// formats each line from the same quota cards the dashboard uses.
fn tray_menu(app: &tauri::AppHandle, quotas: &[(String, String)]) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(app, "quota-title", if quotas.is_empty() { "No pinned quotas · pin them on the Overview" } else { "Pinned quotas · click for details" }, false, None::<&str>)?)?;
    for (id, text) in quotas { menu.append(&MenuItem::with_id(app, format!("quota-{}", id), text, true, None::<&str>)?)?; }
    for (id, text) in [("refresh-quota", "Refresh quotas"), ("open", "Open AI Usage"), ("sync", "Synchronize agents"), ("rescan", "Rescan usage"), ("stop-mcps", "Stop all MCPs on this device"), ("resume-mcps", "Resume MCPs on next use"), ("quit", "Quit and stop services")] {
        menu.append(&MenuItem::with_id(app, id, text, true, None::<&str>)?)?;
    }
    Ok(menu)
}

#[derive(Default)]
struct TrayQuotaLines(Mutex<Vec<(String, String)>>);

fn refresh_tray_quotas(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(broker) = app.try_state::<Arc<Broker>>() else { return; };
        let Ok(lines) = broker.request("tray:quotas", Value::Null).await else { return; };
        let quotas: Vec<(String, String)> = lines.as_array().map(|items| items.iter().filter_map(|l| Some((l["id"].as_str()?.to_owned(), l["text"].as_str()?.to_owned()))).collect()).unwrap_or_default();
        // Scans emit many updates; rebuilding an unchanged menu would close it while open.
        if let Some(previous) = app.try_state::<TrayQuotaLines>() { let mut last = previous.0.lock().unwrap(); if *last == quotas { return; } *last = quotas.clone(); }
        let Some(tray) = app.tray_by_id("main") else { return; };
        if let Ok(menu) = tray_menu(&app, &quotas) { let _ = tray.set_menu(Some(menu)); }
    });
}

const MAX_AUTO_RESTARTS: usize = 5;
const RESTART_WINDOW: Duration = Duration::from_secs(120);
const HEALTHY_UPTIME: Duration = Duration::from_secs(30);

fn summarize_crash_log(path: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() { return None; }
    // Prefer the most recent line naming an Error/Exception; fall back to the last non-version line.
    let chosen = lines.iter().rev().find(|l| l.contains("Error:") || l.contains("Exception") || l.contains("ERR_"))
        .or_else(|| lines.iter().rev().find(|l| !l.starts_with("Node.js v") && !l.starts_with("at ") && **l != "^"))
        .copied()?;
    let clipped: String = chosen.chars().take(220).collect();
    Some(clipped)
}

fn archive_startup_log(directory: &std::path::Path) -> Option<String> {
    let log = directory.join("broker-startup.log");
    let reason = summarize_crash_log(&log);
    if std::fs::metadata(&log).map(|m| m.len() > 0).unwrap_or(false) {
        let _ = std::fs::copy(&log, directory.join("broker-last-crash.log"));
    }
    reason
}

impl Broker {
    fn new(app: tauri::AppHandle) -> Arc<Self> {
        Arc::new(Self {
            app,
            state: Mutex::new(BrokerState {
                live: None,
                status: BackendStatus { state: "starting".into(), attempt: 0, reason: None },
                shutting_down: false,
                restart_times: Vec::new(),
                restarting: false,
                next_generation: 0,
            }),
            pending: Mutex::new(HashMap::new()),
            ready_notify: Notify::new(),
            next: AtomicU64::new(1),
        })
    }

    fn status(&self) -> BackendStatus {
        self.state.lock().unwrap().status.clone()
    }

    fn emit_status(&self, status: &BackendStatus) {
        let _ = self.app.emit("backend:status", status);
    }

    fn write_to(live: &LiveBroker, value: &Value) -> Result<(), String> {
        let mut input = live.input.lock().map_err(|_| "Backend input unavailable")?;
        writeln!(input, "{}", value).and_then(|_| input.flush()).map_err(|_| "Backend disconnected".into())
    }

    fn spawn_now(self: &Arc<Self>) -> Result<(), String> {
        let mut child = build_broker_command(&self.app)?.spawn().map_err(|e| format!("Failed to start backend: {}", e))?;
        let stdout = child.stdout.take().ok_or("Backend stdout unavailable")?;
        let stdin = child.stdin.take().ok_or("Backend stdin unavailable")?;
        let (live, status) = {
            let mut st = self.state.lock().unwrap();
            if st.shutting_down {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Application is shutting down".into());
            }
            st.next_generation += 1;
            let generation = st.next_generation;
            let live = Arc::new(LiveBroker {
                generation,
                input: Mutex::new(stdin),
                child: Mutex::new(child),
                started_at: Instant::now(),
            });
            st.live = Some(live.clone());
            st.restarting = false;
            st.status = BackendStatus { state: "connected".into(), attempt: 0, reason: None };
            (live, st.status.clone())
        };
        self.emit_status(&status);
        self.ready_notify.notify_waiters();

        let broker = self.clone();
        let app = self.app.clone();
        let generation = live.generation;
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break; };
                let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue; };
                if let Some(native_id) = frame.get("nativeId").cloned() {
                    // Native work (Keychain, elevation helpers, notifications) runs on its own thread:
                    // a Keychain prompt waiting for the user must not hold up every other backend
                    // reply and event behind it, which froze the window.
                    let (live, app, frame) = (live.clone(), app.clone(), frame.clone());
                    std::thread::spawn(move || {
                        let response = handle_native_frame(&app, &frame, native_id);
                        let _ = Broker::write_to(&live, &response);
                    });
                } else if let Some(event) = frame["event"].as_str() {
                    if event == "backend:ready" {
                        let status = {
                            let mut st = broker.state.lock().unwrap();
                            if st.live.as_ref().is_some_and(|l| l.generation == generation) {
                                st.status = BackendStatus { state: "connected".into(), attempt: 0, reason: None };
                                Some(st.status.clone())
                            } else { None }
                        };
                        if let Some(status) = status { broker.emit_status(&status); }
                        refresh_tray_quotas(app.clone());
                    }
                    let _ = app.emit(event, frame.get("data").unwrap_or(&Value::Null));
                    if event == "data:updated" { refresh_tray_quotas(app.clone()); }
                } else if let Some(id) = frame["id"].as_u64() {
                    if let Some((_, tx)) = broker.pending.lock().unwrap().remove(&id) {
                        let result = if let Some(err) = frame["error"].as_str() { Err(err.to_string()) } else { Ok(frame["result"].clone()) };
                        let _ = tx.send(result);
                    }
                }
            }
            if let Ok(mut child) = live.child.lock() { let _ = child.try_wait(); }
            let reason = archive_startup_log(&profile_directory());
            broker.handle_exit(generation, reason);
        });
        Ok(())
    }

    fn fail_generation(&self, generation: u64, message: &str) {
        let mut pending = self.pending.lock().unwrap();
        let ids: Vec<u64> = pending.iter().filter(|(_, (g, _))| *g == generation).map(|(id, _)| *id).collect();
        for id in ids {
            if let Some((_, tx)) = pending.remove(&id) {
                let _ = tx.send(Err(message.into()));
            }
        }
    }

    fn handle_exit(self: &Arc<Self>, generation: u64, reason: Option<String>) {
        let schedule: Option<(u32, u64)> = {
            let mut st = self.state.lock().unwrap();
            let current = st.live.as_ref().is_some_and(|l| l.generation == generation);
            if !current {
                return;
            }
            let uptime = st.live.as_ref().map(|l| l.started_at.elapsed()).unwrap_or_default();
            st.live = None;
            if st.shutting_down {
                st.status = BackendStatus { state: "disconnected".into(), attempt: 0, reason: None };
                return;
            }
            let now = Instant::now();
            if uptime >= HEALTHY_UPTIME {
                st.restart_times.clear();
            } else {
                st.restart_times.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
            }
            if st.restart_times.len() >= MAX_AUTO_RESTARTS {
                st.restarting = false;
                st.status = BackendStatus {
                    state: "disconnected".into(),
                    attempt: st.restart_times.len() as u32,
                    reason: Some(reason.clone().unwrap_or_else(|| "Backend stopped repeatedly".into())),
                };
                None
            } else {
                st.restart_times.push(now);
                let attempt = st.restart_times.len() as u32;
                let delay_ms = match attempt { 1 => 500, 2 => 1500, 3 => 3000, 4 => 6000, _ => 10_000 };
                st.restarting = true;
                st.status = BackendStatus { state: "reconnecting".into(), attempt, reason: reason.clone() };
                Some((attempt, delay_ms))
            }
        };

        let status = self.status();
        self.emit_status(&status);
        let err_msg = if schedule.is_some() {
            "Backend reconnecting…".to_string()
        } else {
            reason.clone().map(|r| format!("Backend disconnected ({})", r)).unwrap_or_else(|| "Backend disconnected".into())
        };
        self.fail_generation(generation, &err_msg);

        if let Some((attempt, delay_ms)) = schedule {
            let broker = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let should_spawn = {
                    let st = broker.state.lock().unwrap();
                    !st.shutting_down && st.live.is_none() && st.restarting
                };
                if !should_spawn { return; }
                match broker.spawn_now() {
                    Ok(()) => {
                        let _ = broker.app.emit("data:updated", Value::Null);
                        let _ = broker.app.emit("manager:updated", Value::Null);
                        refresh_tray_quotas(broker.app.clone());
                    }
                    Err(err) => {
                        let status = {
                            let mut st = broker.state.lock().unwrap();
                            st.restarting = false;
                            st.status = BackendStatus { state: "disconnected".into(), attempt, reason: Some(err.clone()) };
                            st.status.clone()
                        };
                        broker.emit_status(&status);
                        let _ = broker.app.emit("backend:error", err);
                        broker.ready_notify.notify_waiters();
                    }
                }
            });
        } else {
            let _ = self.app.emit("backend:error", err_msg);
            self.ready_notify.notify_waiters();
        }
    }

    async fn wait_for_live(self: &Arc<Self>, wait: Duration) -> Result<Arc<LiveBroker>, String> {
        let deadline = Instant::now() + wait;
        loop {
            let (live, transient, reason) = {
                let st = self.state.lock().unwrap();
                let transient = !st.shutting_down && (st.restarting || st.status.state == "starting" || st.status.state == "reconnecting");
                (st.live.clone(), transient, st.status.reason.clone())
            };
            if let Some(live) = live { return Ok(live); }
            if !transient {
                return Err(reason.map(|r| format!("Backend disconnected: {}", r)).unwrap_or_else(|| "Backend disconnected".into()));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("Backend is still reconnecting; retry in a moment".into());
            }
            let notified = self.ready_notify.notified();
            let _ = tokio::time::timeout(remaining.min(Duration::from_millis(500)), notified).await;
        }
    }

    fn is_idempotent_read(method: &str) -> bool {
        matches!(
            method,
            "app:meta"
                | "settings:get"
                | "data:overview"
                | "data:provider"
                | "data:analytics"
                | "data:history"
                | "pricing:catalog"
                | "quota:get"
                | "tray:quotas"
                | "manager:get"
                | "update:status"
                | "sharing:settings"
                | "sharing:exists"
                | "migration:preview"
                | "skill:read"
                | "mcp:localLaunchGet"
        )
    }

    async fn request(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, String> {
        for attempt in 0..2 {
            let live = self.wait_for_live(Duration::from_secs(10)).await?;
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().map_err(|_| "Backend busy")?.insert(id, (live.generation, tx));
            if Self::write_to(&live, &json!({"id": id, "method": method, "params": params})).is_err() {
                self.pending.lock().unwrap().remove(&id);
                let reason = archive_startup_log(&profile_directory());
                self.handle_exit(live.generation, reason);
                if attempt == 0 { continue; }
                return Err("Backend disconnected".into());
            }
            let result = tokio::time::timeout(Duration::from_secs(180), rx).await;
            self.pending.lock().unwrap().remove(&id);
            match result {
                Err(_) => return Err("Operation timed out".into()),
                Ok(Err(_)) => {
                    if attempt == 0 && Self::is_idempotent_read(method) { continue; }
                    return Err("Backend stopped".into());
                }
                Ok(Ok(Err(err))) if attempt == 0 && Self::is_idempotent_read(method) && err.starts_with("Backend reconnecting") => {
                    continue;
                }
                Ok(Ok(val)) => return val,
            }
        }
        Err("Backend disconnected".into())
    }

    async fn restart_manual(self: &Arc<Self>) -> Result<BackendStatus, String> {
        let old = {
            let mut st = self.state.lock().unwrap();
            if st.shutting_down { return Err("Application is shutting down".into()); }
            st.restart_times.clear();
            st.restarting = true;
            st.status = BackendStatus { state: "reconnecting".into(), attempt: 1, reason: None };
            st.live.take()
        };
        let status = self.status();
        self.emit_status(&status);
        if let Some(old) = old {
            self.fail_generation(old.generation, "Backend restarting…");
            let _ = Self::write_to(&old, &json!({"id": 0, "method": "app:shutdown"}));
            tauri::async_runtime::spawn_blocking(move || {
                if let Ok(mut child) = old.child.lock() {
                    for _ in 0..15 {
                        if child.try_wait().ok().flatten().is_some() { return; }
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }).await.ok();
        }
        self.spawn_now()?;
        let _ = self.app.emit("data:updated", Value::Null);
        let _ = self.app.emit("manager:updated", Value::Null);
        refresh_tray_quotas(self.app.clone());
        Ok(self.status())
    }

    fn shutdown(&self) {
        let live = {
            let mut st = self.state.lock().unwrap();
            st.shutting_down = true;
            st.restarting = false;
            st.live.take()
        };
        if let Some(live) = live {
            let _ = Self::write_to(&live, &json!({"id": 0, "method": "app:shutdown"}));
            if let Ok(mut child) = live.child.lock() {
                for _ in 0..30 {
                    if child.try_wait().ok().flatten().is_some() { return; }
                    std::thread::sleep(Duration::from_millis(100));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[tauri::command]
async fn rpc(method: String, params: Option<Value>, broker: tauri::State<'_, Arc<Broker>>) -> Result<Value, String> {
    broker.inner().request(&method, params.unwrap_or(Value::Null)).await
}

#[tauri::command]
fn backend_status(broker: tauri::State<'_, Arc<Broker>>) -> BackendStatus {
    broker.status()
}

#[tauri::command]
async fn restart_broker(broker: tauri::State<'_, Arc<Broker>>) -> Result<BackendStatus, String> {
    broker.inner().restart_manual().await
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder().map(|p| p.to_string()))
        .await.map_err(|e| e.to_string())
}
#[tauri::command]
async fn pick_json_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || app.dialog().file().add_filter("JSON", &["json"]).blocking_pick_file().map(|p| p.to_string()))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
fn open_path(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if !p.exists() { return Err("Path does not exist".into()); }
    if p.is_file() {
        let ext = p.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
        if !["txt", "md", "json", "toml", "yaml", "yml", "log", "csv", "pdf"].contains(&ext.as_str()) {
            return Err("Open the parent folder to access this file".into());
        }
    }
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())?;
    Ok(String::new())
}

#[cfg(windows)]
fn crypt(value: &str, decrypt: bool) -> Result<String, String> {
    use windows_sys::Win32::{Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN}, Foundation::LocalFree};
    let mut input = if decrypt { STANDARD.decode(value).map_err(|_| "Invalid encrypted credential")? } else { value.as_bytes().to_vec() };
    let blob = CRYPT_INTEGER_BLOB { cbData: input.len() as u32, pbData: input.as_mut_ptr() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let ok = unsafe {
        if decrypt { CryptUnprotectData(&blob, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
        else { CryptProtectData(&blob, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
    };
    input.fill(0);
    if ok == 0 { return Err("Windows could not unlock this credential for the current user".into()); }
    let bytes = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData as _); }
    if decrypt { String::from_utf8(bytes).map_err(|_| "Credential is not UTF-8".into()) } else { Ok(STANDARD.encode(bytes)) }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn aes_gcm_crypt(key: &[u8], prefix: &str, value: &str, decrypt: bool) -> Result<String, String> {
    use aes_gcm::{Aes256Gcm, Nonce, aead::{Aead, AeadCore, KeyInit, OsRng}};
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid vault key")?;
    if decrypt {
        let payload = value.strip_prefix(prefix).ok_or("Credential belongs to another operating system; use encrypted sharing to import it")?;
        let bytes = STANDARD.decode(payload).map_err(|_| "Invalid encrypted credential")?;
        if bytes.len() < 28 { return Err("Invalid encrypted credential".into()); }
        let plaintext = cipher.decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..]).map_err(|_| "Unable to decrypt the saved credential")?;
        String::from_utf8(plaintext).map_err(|_| "Credential is not UTF-8".into())
    } else {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ciphertext = cipher.encrypt(&nonce, value.as_bytes()).map_err(|_| "Unable to encrypt credential")?;
        let mut bytes = nonce.to_vec(); bytes.extend(ciphertext);
        Ok(format!("{}{}", prefix, STANDARD.encode(bytes)))
    }
}

#[cfg(target_os = "macos")]
fn crypt(value: &str, decrypt: bool) -> Result<String, String> {
    use aes_gcm::{Aes256Gcm, aead::{KeyInit, OsRng}};
    use security_framework::passwords::{get_generic_password, set_generic_password};
    const SERVICE: &str = "io.github.clascheurduturfu.aiusage";
    const ACCOUNT: &str = "vault-aes256-v1";
    // One Keychain read per app run: each read is a round-trip to securityd and, after an update,
    // a prompt. Calls are serialized so concurrent decrypts wait for that one prompt.
    static VAULT_KEY: std::sync::Mutex<Option<Vec<u8>>> = std::sync::Mutex::new(None);
    let mut slot = VAULT_KEY.lock().map_err(|_| "Keychain vault key unavailable")?;
    if slot.is_none() {
        *slot = Some(match get_generic_password(SERVICE, ACCOUNT) {
            Ok(key) => key,
            Err(error) if error.code() == -25300 && !decrypt => {
                let key = Aes256Gcm::generate_key(OsRng).to_vec();
                set_generic_password(SERVICE, ACCOUNT, &key).map_err(|error| format!("macOS Keychain could not save AI Usage credentials ({}). Unlock your login keychain in Keychain Access, then retry Import or Sign in.", error.code()))?;
                key
            },
            Err(_) => return Err("Unlock macOS Keychain to access AI Usage credentials".into()),
        });
    }
    let mut key = slot.as_ref().unwrap().clone();
    drop(slot);
    let result = aes_gcm_crypt(&key, "mac-v1:", value, decrypt);
    key.fill(0);
    result
}

#[cfg(target_os = "linux")]
fn decode_linux_vault_key(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.len() == 32 { return Ok(bytes); }
    let text = std::str::from_utf8(&bytes).map_err(|_| "Invalid vault key in Linux Secret Service")?;
    let decoded = STANDARD.decode(text.trim()).map_err(|_| "Invalid vault key in Linux Secret Service")?;
    if decoded.len() != 32 { return Err("Invalid vault key length in Linux Secret Service".into()); }
    Ok(decoded)
}

#[cfg(target_os = "linux")]
fn crypt(value: &str, decrypt: bool) -> Result<String, String> {
    use aes_gcm::{Aes256Gcm, aead::{KeyInit, OsRng}};
    use secret_service::{blocking::SecretService, EncryptionType};
    const SERVICE: &str = "io.github.clascheurduturfu.aiusage";
    const ACCOUNT: &str = "vault-aes256-v1";
    // One Secret Service read per app run; serialized so concurrent calls share one unlock prompt.
    static VAULT_KEY: std::sync::Mutex<Option<Vec<u8>>> = std::sync::Mutex::new(None);
    let mut slot = VAULT_KEY.lock().map_err(|_| "Secret Service vault key unavailable")?;
    if slot.is_none() {
        let ss = SecretService::connect(EncryptionType::Dh)
            .map_err(|_| "Linux Secret Service is unavailable. Ensure GNOME Keyring or KWallet is running and unlocked.")?;
        let attrs = HashMap::from([("service", SERVICE), ("account", ACCOUNT)]);
        let found = ss.search_items(attrs.clone())
            .map_err(|_| "Could not read Linux Secret Service. Unlock your login keyring, then retry.")?;
        let key = if let Some(item) = found.unlocked.first() {
            decode_linux_vault_key(item.get_secret().map_err(|_| "Could not read AI Usage vault key from Linux Secret Service")?)?
        } else if let Some(item) = found.locked.first() {
            item.unlock().map_err(|_| "Unlock your Linux keyring to access AI Usage credentials")?;
            decode_linux_vault_key(item.get_secret().map_err(|_| "Could not read AI Usage vault key from Linux Secret Service")?)?
        } else if !decrypt {
            let collection = ss.get_default_collection()
                .map_err(|_| "No default keyring collection is available in Linux Secret Service")?;
            if collection.is_locked().unwrap_or(false) {
                collection.unlock().map_err(|_| "Unlock your Linux keyring to save AI Usage credentials")?;
            }
            let key = Aes256Gcm::generate_key(OsRng).to_vec();
            let encoded = STANDARD.encode(&key);
            collection.create_item("AI Usage vault key", attrs, encoded.as_bytes(), true, "text/plain")
                .map_err(|_| "Linux Secret Service could not save AI Usage credentials. Unlock your login keyring, then retry Import or Sign in.")?;
            key
        } else {
            return Err("Unlock or initialize your Linux keyring to access AI Usage credentials".into());
        };
        *slot = Some(key);
    }
    let mut key = slot.as_ref().unwrap().clone();
    drop(slot);
    let result = aes_gcm_crypt(&key, "linux-v1:", value, decrypt);
    key.fill(0);
    result
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn crypt(_value: &str, _decrypt: bool) -> Result<String, String> {
    Err("Native keychain support is required for this platform".into())
}

#[cfg(windows)]
fn desktop_policy(method: &str, value: &str) -> Result<Value, String> {
    use winreg::{RegKey, enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE}};
    let root = RegKey::predef(HKEY_CURRENT_USER);
    let paths = ["Software\\Policies\\Claude", "Software\\Policies\\Anthropic\\Claude"];
    let names = ["inferenceProvider", "inferenceGatewayBaseUrl", "inferenceGatewayApiKey", "inferenceGatewayAuthScheme", "inferenceCredentialKind", "deploymentMode", "disableDeploymentModeChooser", "inferenceModels"];
    let mut snapshot = serde_json::Map::new();
    for path in paths {
        let mut fields = serde_json::Map::new();
        if let Ok(key) = root.open_subkey_with_flags(path, KEY_READ) {
            for name in names {
                let value = if name == "disableDeploymentModeChooser" { key.get_value::<u32, _>(name).ok().map(|v| json!(v)) }
                    else { key.get_value::<String, _>(name).ok().map(Value::String) };
                fields.insert(name.into(), value.unwrap_or(Value::Null));
            }
        } else { for name in names { fields.insert(name.into(), Value::Null); } }
        snapshot.insert(path.into(), Value::Object(fields));
    }
    if method == "desktop-read" { return Ok(Value::String(Value::Object(snapshot).to_string())); }
    let data: Value = serde_json::from_str(value).map_err(|_| "Invalid policy payload")?;
    if method == "desktop-restore" {
        for path in paths { for name in names {
            if snapshot[path][name] != data["after"][name] { return Err("Desktop policy has newer edits; restore was refused".into()); }
        } }
    }
    let write_values = |restoring: bool| -> Result<(), String> {
        for path in paths {
            let (key, _) = root.create_subkey_with_flags(path, KEY_READ | KEY_WRITE).map_err(|_| "Windows denied access to Claude Desktop policies")?;
            for name in names {
                let desired = if restoring { &data["before"][path][name] } else { &data[name] };
                if desired.is_null() { let _ = key.delete_value(name); }
                else if name == "disableDeploymentModeChooser" { key.set_value(name, &(desired.as_u64().unwrap_or(1) as u32)).map_err(|_| "Unable to write desktop policy")?; }
                else { key.set_value(name, &desired.as_str().ok_or("Invalid policy field")?).map_err(|_| "Unable to write desktop policy")?; }
            }
        }
        Ok(())
    };
    if let Err(error) = write_values(method == "desktop-restore") {
        for path in paths {
            if let Ok(key) = root.open_subkey_with_flags(path, KEY_WRITE) {
                for name in names { let old = &snapshot[path][name]; if old.is_null() { let _ = key.delete_value(name); }
                    else if name == "disableDeploymentModeChooser" { let _ = key.set_value(name, &(old.as_u64().unwrap_or(0) as u32)); }
                    else { let _ = key.set_value(name, &old.as_str().unwrap_or("")); } }
            }
        }
        return Err(error);
    }
    Ok(Value::String(String::new()))
}

#[cfg(target_os = "macos")]
fn desktop_policy(method: &str, value: &str) -> Result<Value, String> {
    const DOMAIN: &str = "com.anthropic.claudefordesktop";
    let names = ["inferenceProvider", "inferenceGatewayBaseUrl", "inferenceGatewayApiKey", "inferenceGatewayAuthScheme", "inferenceCredentialKind", "deploymentMode", "disableDeploymentModeChooser", "inferenceModels"];
    let output = Command::new("/usr/bin/defaults").args(["export", DOMAIN, "-"]).output().map_err(|_| "Cannot read Claude Desktop preferences")?;
    let mut document = if output.status.success() { plist::Value::from_reader(std::io::Cursor::new(output.stdout)).map_err(|_| "Invalid Claude Desktop preference file")? } else { plist::Value::Dictionary(plist::Dictionary::new()) };
    let fields = document.as_dictionary_mut().ok_or("Invalid Claude Desktop preferences")?;
    let mut snapshot = serde_json::Map::new();
    for name in names {
        let field = fields.get(name).map(|v| match v { plist::Value::String(s) => Value::String(s.clone()), plist::Value::Boolean(v) => json!(*v as u32), plist::Value::Integer(i) => json!(i.as_unsigned().unwrap_or(0)), _ => Value::Null }).unwrap_or(Value::Null);
        snapshot.insert(name.into(), field);
    }
    if method == "desktop-read" { return Ok(Value::String(json!({ DOMAIN: snapshot }).to_string())); }
    let data: Value = serde_json::from_str(value).map_err(|_| "Invalid policy payload")?;
    let restoring = method == "desktop-restore";
    if restoring && names.iter().any(|name| snapshot[*name] != data["after"][*name]) { return Err("Claude Desktop preferences have newer edits; standard profile was refused".into()); }
    for name in names {
        let desired = if restoring { &data["before"][DOMAIN][name] } else { &data[name] };
        if desired.is_null() { fields.remove(name); }
        else if name == "disableDeploymentModeChooser" { fields.insert(name.into(), plist::Value::Boolean(desired.as_u64().unwrap_or(1) != 0)); }
        else { fields.insert(name.into(), plist::Value::String(desired.as_str().ok_or("Invalid preference value")?.into())); }
    }
    let mut bytes = Vec::new(); document.to_writer_xml(&mut bytes).map_err(|_| "Cannot encode Claude Desktop preferences")?;
    // Keep credentials off command-line arguments. defaults talks to cfprefsd
    // and preserves the unrelated fields collected above.
    let mut child = Command::new("/usr/bin/defaults").args(["import", DOMAIN, "-"]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|_| "Cannot save Claude Desktop preferences")?;
    child.stdin.take().unwrap().write_all(&bytes).map_err(|_| "Cannot write preferences")?;
    bytes.fill(0);
    if !child.wait().map_err(|_| "Cannot finish preference update")?.success() { return Err("macOS denied access to Claude Desktop preferences".into()); }
    Ok(Value::String(String::new()))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn desktop_policy(_method: &str, _value: &str) -> Result<Value, String> { Err("Claude Desktop policy adapter is only available on Windows and macOS".into()) }

#[cfg(windows)]
fn desktop_with_elevation(method: &str, value: &str) -> Result<Value, String> {
    match desktop_policy(method, value) {
        Err(error) if error.contains("denied access") => {
            let directory = std::path::PathBuf::from(std::env::var("USERPROFILE").map_err(|_| "User folder unavailable")?).join("Desktop/agent");
            std::fs::create_dir_all(&directory).map_err(|_| "Unable to create elevation helper")?;
            let id = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let payload = directory.join(format!("aiu-desktop-{}.protected.json", id));
            let status = directory.join(format!("aiu-desktop-{}.result.json", id));
            let helper = directory.join(format!("aiu-desktop-{}.bat", id));
            let before = desktop_policy("desktop-read", "")?;
            let request = json!({"method": method, "protected": crypt(value, false)?, "protectedExpected": crypt(before.as_str().ok_or("Policy snapshot unavailable")?, false)?});
            std::fs::write(&payload, request.to_string()).map_err(|_| "Unable to save protected policy request")?;
            let quote = |text: &str| format!("'{}'", text.replace('\'', "''"));
            let exe = runtime_path(std::env::current_exe().map_err(|_| "Application path unavailable")?);
            let args = format!("\"--desktop-policy-file={}\" \"--desktop-policy-result={}\"", payload.display(), status.display());
            let script = format!("try {{ $p=Start-Process -FilePath {} -ArgumentList {} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode }} catch {{ [IO.File]::WriteAllText({}, '{{\"ok\":false,\"error\":\"Windows approval was declined or failed\"}}'); exit 1 }}", quote(&exe.to_string_lossy()), quote(&args), quote(&status.to_string_lossy()));
            let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let batch = format!("@echo off\r\ntitle AI Usage - Claude Desktop Windows approval\r\necho Claude Desktop policy {} needs Windows administrator approval.\r\necho Your previous policy has been backed up.\r\necho Press a key, then approve the Windows prompt.\r\npause >nul\r\npowershell.exe -NoProfile -EncodedCommand {}\r\nif errorlevel 1 echo Approval failed. Return to AI Usage and retry.\r\npause\r\n", if method == "desktop-restore" { "restore" } else { "setup" }, STANDARD.encode(bytes));
            std::fs::write(&helper, batch).map_err(|_| "Unable to write elevation helper")?;
            use std::os::windows::process::CommandExt;
            Command::new("cmd.exe").arg("/c").arg(&helper).creation_flags(0x00000010).spawn().map_err(|_| "Unable to open the approval terminal")?;
            Ok(Value::String(json!({"pending": true, "statusFile": status, "helper": helper}).to_string()))
        }
        result => result,
    }
}

#[cfg(not(windows))]
fn desktop_with_elevation(method: &str, value: &str) -> Result<Value, String> { desktop_policy(method, value) }

fn profile_directory() -> std::path::PathBuf {
    if let Some(profile) = std::env::args().find_map(|a| a.strip_prefix("--profile=").map(str::to_owned)) { return profile.into(); }
    if cfg!(target_os = "macos") { return std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library/Application Support/AI Usage"); }
    if cfg!(target_os = "linux") {
        let base = std::env::var("XDG_DATA_HOME").ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty() && std::path::Path::new(v).is_absolute()).map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/share"));
        return base.join("ai-usage");
    }
    std::path::PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("AI Usage for Windows")
}

fn pool_directory() -> std::path::PathBuf {
    std::env::var("AIU_POOL").map(std::path::PathBuf::from).unwrap_or_else(|_| std::path::PathBuf::from(std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default()).join(".agents"))
}

/// Relays and coding agents can start AI Usage from inside their own MSIX package
/// (Codex, Claude desktop). Windows then redirects AppData writes into that
/// package's private LocalCache, and the app disappears with the client. Relaunch
/// through Explorer so the app always runs as an ordinary desktop process.
#[cfg(windows)]
fn escape_package_sandbox() -> bool {
    use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    const APPMODEL_ERROR_NO_PACKAGE: u32 = 15700;
    let mut length = 0u32;
    if unsafe { GetCurrentPackageFullName(&mut length, std::ptr::null_mut()) } == APPMODEL_ERROR_NO_PACKAGE { return false; }
    // Development profiles and helper modes keep their arguments; only normal launches relaunch.
    if std::env::args().skip(1).any(|a| a != "--hidden") { return false; }
    let Ok(exe) = std::env::current_exe().map(runtime_path) else { return false; };
    // A copy installed inside another package's LocalCache does not exist outside it.
    if sandboxed_install(&exe) { return false; }
    if std::env::args().any(|a| a == "--hidden") { let _ = std::fs::write(pool_directory().join("start-hidden.flag"), std::process::id().to_string()); }
    Command::new("explorer.exe").arg(exe).spawn().is_ok()
}

fn sandboxed_install(exe: &std::path::Path) -> bool {
    let text = exe.to_string_lossy().to_lowercase().replace('/', "\\");
    text.contains(r"\appdata\local\packages\") && text.contains(r"\localcache\")
}

/// A second launch only shows the dashboard when a person asked for it. Relays and the
/// CLI relaunch with --hidden (or the Explorer hidden flag) after a dropped connection.
fn second_launch_wants_window(argv: &[String]) -> bool { !argv.iter().any(|a| a == "--hidden") && !take_hidden_flag() }

/// Explorer cannot pass --hidden, so an escaped relay launch leaves a short-lived flag.
fn take_hidden_flag() -> bool {
    let flag = pool_directory().join("start-hidden.flag");
    let fresh = std::fs::metadata(&flag).ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() < 120);
    let _ = std::fs::remove_file(&flag);
    fresh
}

fn runtime_path(value: std::path::PathBuf) -> std::path::PathBuf {
    // Node's module loader does not accept the extended Windows prefix returned by current_exe.
    let text = value.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") { return format!(r"\\{}", unc).into(); }
    text.strip_prefix(r"\\?\").unwrap_or(&text).into()
}

/// macOS: back to a menu-bar-only app once the main window is gone. Deferred to the next turn of the
/// main run loop: changing the activation policy from inside the window's own teardown does not
/// always stick, which left a dead Dock icon behind.
#[cfg(target_os = "macos")]
fn leave_dock(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if handle.get_webview_window("main").is_some() { return; }
        let _ = handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
        let _ = handle.set_dock_visibility(false);
    });
}

fn open_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    { let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular); let _ = app.set_dock_visibility(true); }
    if let Some(window) = app.get_webview_window("main") {
        // show() + set_focus() leave a window minimized to the taskbar where it is: restore it first.
        if window.is_minimized().unwrap_or(false) { let _ = window.unminimize(); }
        let _ = window.show();
        // Windows can refuse a plain focus request and only flash the taskbar button; a brief
        // topmost toggle brings the window above the others without keeping it pinned there.
        #[cfg(target_os = "windows")]
        { let _ = window.set_always_on_top(true); let _ = window.set_always_on_top(false); }
        let _ = window.set_focus();
        return;
    }
    let saved: Value = std::fs::read_to_string(profile_directory().join("window.json")).ok().and_then(|v| serde_json::from_str(&v).ok()).unwrap_or(Value::Null);
    let width = saved["width"].as_f64().unwrap_or(1440.0).clamp(760.0, 3840.0);
    let height = saved["height"].as_f64().unwrap_or(920.0).clamp(600.0, 2160.0);
    if let Ok(window) = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(format!("AI Usage v{}", env!("CARGO_PKG_VERSION").replace(".0-beta.", "-beta-").replace(".0-rc.", "-rc-"))).inner_size(width, height).min_inner_size(760.0, 600.0).visible(false).build() {
        if let (Some(x), Some(y)) = (saved["x"].as_i64(), saved["y"].as_i64()) {
            let visible = window.available_monitors().unwrap_or_default().iter().any(|m| {
                let p = m.position(); let s = m.size(); x >= p.x as i64 && y >= p.y as i64 && x < p.x as i64 + s.width as i64 && y < p.y as i64 + s.height as i64
            });
            if visible { let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32)); }
        }
        if saved["maximized"].as_bool().unwrap_or(false) { let _ = window.maximize(); }
        let _ = window.show();
    }
}

const POPOVER_WIDTH: f64 = 404.0;
const POPOVER_MIN_HEIGHT: f64 = 240.0;
const POPOVER_MAX_HEIGHT: f64 = 588.0;
const POPOVER_DEFAULT_HEIGHT: f64 = 440.0;
const POPOVER_IDLE_REAP_SECS: u64 = 60;

#[derive(Clone, Copy)]
struct PopoverAnchor {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PopoverOpenPayload {
    generation: u64,
    caret_x: f64,
    placement: &'static str,
}

#[derive(Default)]
struct PopoverState(Mutex<PopoverTracker>);

struct PopoverTracker {
    generation: u64,
    visible: bool,
    closing: bool,
    reap_token: u64,
    last_blur_close: Option<Instant>,
    last_anchor: Option<PopoverAnchor>,
    caret_x: f64,
    placement: &'static str,
    logical_height: f64,
}

impl Default for PopoverTracker {
    fn default() -> Self {
        Self {
            generation: 0,
            visible: false,
            closing: false,
            reap_token: 0,
            last_blur_close: None,
            last_anchor: None,
            caret_x: POPOVER_WIDTH * 0.5,
            placement: "top",
            logical_height: POPOVER_DEFAULT_HEIGHT,
        }
    }
}

fn anchor_from_tray(position: tauri::PhysicalPosition<f64>, rect: Option<tauri::Rect>, scale: f64) -> PopoverAnchor {
    if let Some(r) = rect {
        let p = r.position.to_physical::<f64>(scale);
        let s = r.size.to_physical::<f64>(scale);
        if s.width > 0.0 && s.height > 0.0 {
            return PopoverAnchor { x: p.x, y: p.y, width: s.width, height: s.height };
        }
    }
    PopoverAnchor { x: position.x, y: position.y, width: 0.0, height: 0.0 }
}

fn place_popover_window(window: &WebviewWindow, anchor: PopoverAnchor, height: f64) -> (f64, &'static str) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let width_px = POPOVER_WIDTH * scale;
    let height_px = height * scale;
    let center_x = anchor.x + anchor.width * 0.5;
    let center_y = anchor.y + anchor.height * 0.5;

    let monitor = window.available_monitors().unwrap_or_default().into_iter().find(|m| {
        let p = m.position(); let s = m.size();
        center_x >= p.x as f64 && center_x < (p.x as i64 + s.width as i64) as f64
            && center_y >= p.y as f64 && center_y < (p.y as i64 + s.height as i64) as f64
    }).or_else(|| window.current_monitor().ok().flatten());

    let (mut x, mut y, placement) = if let Some(ref m) = monitor {
        let p = m.position(); let s = m.size();
        let from_top = center_y < p.y as f64 + s.height as f64 * 0.5;
        let x0 = center_x - width_px * 0.5;
        let y0 = if from_top {
            anchor.y + anchor.height + 1.0 * scale
        } else {
            anchor.y - height_px - 1.0 * scale
        };
        let margin = 6.0 * scale;
        let right = (p.x as f64 + s.width as f64 - width_px - margin).max(p.x as f64 + margin);
        let bottom = (p.y as f64 + s.height as f64 - height_px - margin).max(p.y as f64 + margin);
        (x0.clamp(p.x as f64 + margin, right), y0.clamp(p.y as f64 + margin, bottom), if from_top { "top" } else { "bottom" })
    } else {
        (center_x - width_px * 0.5, anchor.y + anchor.height + 2.0 * scale, "top")
    };
    if !x.is_finite() { x = 0.0; }
    if !y.is_finite() { y = 0.0; }
    let _ = window.set_position(tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32));
    // Caret offset in logical coordinates relative to the popover window (14px horizontal stage inset).
    let caret_x = ((center_x - x) / scale).clamp(36.0, POPOVER_WIDTH - 36.0);
    (caret_x, placement)
}

fn hide_popover_if_current(app: &tauri::AppHandle, generation: u64) {
    let reap_token = {
        let popover = app.state::<PopoverState>();
        let mut state = popover.0.lock().unwrap();
        if state.generation != generation { return; }
        state.closing = false;
        state.visible = false;
        state.reap_token += 1;
        state.reap_token
    };
    if let Some(window) = app.get_webview_window("quota-popover") { let _ = window.hide(); }
    // Keep the WebView warm briefly for instant 120Hz repeat opens, then destroy it to reclaim all RAM.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(POPOVER_IDLE_REAP_SECS)).await;
        let should_reap = {
            let popover = handle.state::<PopoverState>();
            let state = popover.0.lock().unwrap();
            state.reap_token == reap_token && !state.visible && !state.closing
        };
        if should_reap {
            if let Some(window) = handle.get_webview_window("quota-popover") {
                let _ = window.destroy();
            }
        }
    });
}

fn begin_close_popover(app: &tauri::AppHandle, from_blur: bool) {
    let generation = {
        let popover = app.state::<PopoverState>();
        let mut state = popover.0.lock().unwrap();
        if from_blur { state.last_blur_close = Some(Instant::now()); }
        if state.closing || !state.visible { return; }
        state.closing = true;
        state.generation
    };
    let _ = app.emit_to("quota-popover", "popover:closing", generation);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(190)).await;
        hide_popover_if_current(&handle, generation);
    });
}

#[tauri::command]
fn open_dashboard(app: tauri::AppHandle) {
    if app.get_webview_window("quota-popover").is_some() { begin_close_popover(&app, false); }
    open_window(&app);
}

#[tauri::command]
fn popover_anchor(app: tauri::AppHandle) -> PopoverOpenPayload {
    let popover = app.state::<PopoverState>();
    let state = popover.0.lock().unwrap();
    PopoverOpenPayload {
        generation: state.generation,
        caret_x: state.caret_x,
        placement: state.placement,
    }
}

#[tauri::command]
fn show_popover(app: tauri::AppHandle, generation: u64) {
    let should_show = {
        let popover = app.state::<PopoverState>();
        let mut state = popover.0.lock().unwrap();
        if state.generation == generation && !state.closing && !state.visible {
            state.visible = true;
            true
        } else {
            false
        }
    };
    if should_show {
        if let Some(window) = app.get_webview_window("quota-popover") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
fn resize_popover(app: tauri::AppHandle, generation: u64, height: f64) {
    if !height.is_finite() { return; }
    let clamped = height.clamp(POPOVER_MIN_HEIGHT, POPOVER_MAX_HEIGHT);
    let anchor = {
        let popover = app.state::<PopoverState>();
        let mut state = popover.0.lock().unwrap();
        if state.generation != generation || state.closing { return; }
        if (clamped - state.logical_height).abs() < 1.5 { return; }
        state.logical_height = clamped;
        state.last_anchor
    };
    if let Some(window) = app.get_webview_window("quota-popover") {
        let _ = window.set_size(tauri::LogicalSize::new(POPOVER_WIDTH, clamped));
        if let Some(anchor) = anchor {
            let _ = place_popover_window(&window, anchor, clamped);
        }
    }
}

#[tauri::command]
fn hide_popover(app: tauri::AppHandle) {
    if app.get_webview_window("quota-popover").is_some() { begin_close_popover(&app, false); }
}

#[tauri::command]
fn finish_close_popover(app: tauri::AppHandle, generation: u64) {
    hide_popover_if_current(&app, generation);
}

fn toggle_popover(app: &tauri::AppHandle, position: tauri::PhysicalPosition<f64>, rect: Option<tauri::Rect>) {
    enum Action {
        Close,
        Ignore,
        Reuse(WebviewWindow, u64, f64),
        Create(u64, f64),
    }

    let action = {
        let popover = app.state::<PopoverState>();
        let mut state = popover.0.lock().unwrap();
        if state.last_blur_close.is_some_and(|t| t.elapsed() < Duration::from_millis(220)) {
            state.last_blur_close = None;
            Action::Ignore
        } else if let Some(window) = app.get_webview_window("quota-popover") {
            if !state.closing && state.visible && window.is_visible().unwrap_or(false) {
                Action::Close
            } else {
                // Cancel any pending close or idle reap and reopen smoothly in place.
                state.generation += 1;
                state.closing = false;
                state.visible = true;
                state.reap_token += 1;
                state.last_blur_close = None;
                Action::Reuse(window, state.generation, state.logical_height)
            }
        } else {
            state.generation += 1;
            state.closing = false;
            state.visible = false;
            state.reap_token += 1;
            state.last_blur_close = None;
            Action::Create(state.generation, state.logical_height)
        }
    };

    match action {
        Action::Ignore => {}
        Action::Close => begin_close_popover(app, false),
        Action::Reuse(window, generation, height) => {
            let scale = window.scale_factor().unwrap_or(1.0);
            let anchor = anchor_from_tray(position, rect, scale);
            let (caret_x, placement) = place_popover_window(&window, anchor, height);
            {
                let popover = app.state::<PopoverState>();
                let mut state = popover.0.lock().unwrap();
                state.last_anchor = Some(anchor);
                state.caret_x = caret_x;
                state.placement = placement;
            }
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit_to("quota-popover", "popover:open", PopoverOpenPayload { generation, caret_x, placement });
        }
        Action::Create(generation, height) => {
            let initial_url = format!("index.html?popover=1&gen={}", generation);
            if let Ok(window) = WebviewWindowBuilder::new(app, "quota-popover", WebviewUrl::App(initial_url.into()))
                .title("AI Usage · Capacity").inner_size(POPOVER_WIDTH, height).decorations(false).resizable(false)
                .transparent(true).shadow(false).always_on_top(true).skip_taskbar(true).visible(false)
                .visible_on_all_workspaces(true).build() {
                let scale = window.scale_factor().unwrap_or(1.0);
                let anchor = anchor_from_tray(position, rect, scale);
                let (caret_x, placement) = place_popover_window(&window, anchor, height);
                {
                    let popover = app.state::<PopoverState>();
                    let mut state = popover.0.lock().unwrap();
                    state.last_anchor = Some(anchor);
                    state.caret_x = caret_x;
                    state.placement = placement;
                }
                // Fallback reveal only if the webview takes unexpectedly long to hydrate.
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    show_popover(handle, generation);
                });
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn stage_binary(source: &std::path::Path, destination: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let bytes = std::fs::read(source)?;
    if std::fs::read(destination).ok().as_deref() == Some(bytes.as_slice()) {
        let _ = std::fs::set_permissions(destination, std::fs::Permissions::from_mode(0o755));
        return Ok(());
    }
    if let Some(parent) = destination.parent() { std::fs::create_dir_all(parent)?; }
    let temp = destination.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temp, &bytes)?;
    std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(temp, destination)
}

#[cfg(target_os = "linux")]
fn find_executable(name: &str) -> Option<std::path::PathBuf> {
    let candidate = std::path::Path::new(name);
    if candidate.is_absolute() { return candidate.is_file().then(|| candidate.to_path_buf()); }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var).map(|dir| dir.join(name)).find(|p| p.is_file())
}

#[cfg(target_os = "linux")]
fn launch_linux_terminal(script: &str) -> Result<(), String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(term) = std::env::var("TERMINAL") {
        if !term.trim().is_empty() { candidates.push(term.trim().to_owned()); }
    }
    candidates.extend([
        "x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal",
        "mate-terminal", "tilix", "alacritty", "kitty", "wezterm", "foot", "xterm",
    ].into_iter().map(str::to_owned));
    let Some(terminal) = candidates.into_iter().find_map(|c| find_executable(&c)) else {
        return Err("No supported Linux terminal emulator was found (set $TERMINAL or install gnome-terminal/konsole/xterm)".into());
    };
    let name = terminal.file_name().and_then(|v| v.to_str()).unwrap_or("");
    let mut cmd = Command::new(&terminal);
    match name {
        "gnome-terminal" | "gnome-terminal.wrapper" | "mate-terminal" | "tilix" => { cmd.args(["--", script]); }
        "wezterm" => { cmd.args(["start", "--", script]); }
        "kitty" | "foot" => { cmd.arg(script); }
        _ => { cmd.args(["-e", script]); }
    }
    for var in ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] { cmd.env_remove(var); }
    if let Ok(ld) = std::env::var("LD_LIBRARY_PATH") {
        let clean: Vec<_> = ld.split(':').filter(|p| !p.is_empty() && !p.starts_with("/tmp/.mount_")).collect();
        if clean.is_empty() { cmd.env_remove("LD_LIBRARY_PATH"); } else { cmd.env("LD_LIBRARY_PATH", clean.join(":")); }
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| "Unable to open terminal emulator".to_string())?;
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_autostart(app: &tauri::AppHandle, enable: bool) -> Result<(), String> {
    if let Some(appimage) = std::env::var("APPIMAGE").ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty() && std::path::Path::new(v).is_file()) {
        let config_dir = std::env::var("XDG_CONFIG_HOME").ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty() && std::path::Path::new(v).is_absolute()).map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".config"));
        let desktop_file = config_dir.join("autostart/io.github.clascheurduturfu.aiusage.desktop");
        let _ = app.autolaunch().disable();
        if enable {
            std::fs::create_dir_all(desktop_file.parent().unwrap()).map_err(|e| e.to_string())?;
            let escaped = appimage.replace('\\', "\\\\").replace('"', "\\\"").replace('$', "\\$").replace('`', "\\`");
            let entry = format!("[Desktop Entry]\nType=Application\nVersion=1.0\nName=AI Usage\nComment=AI Usage and agent endpoint manager\nExec=\"{}\" --hidden\nStartupNotify=false\nTerminal=false\n", escaped);
            std::fs::write(&desktop_file, entry).map_err(|e| e.to_string())?;
        } else {
            let _ = std::fs::remove_file(&desktop_file);
        }
        return Ok(());
    }
    let result = if enable { app.autolaunch().enable() } else { app.autolaunch().disable() };
    result.map_err(|e| e.to_string())
}

fn fallback_popover_position(app: &tauri::AppHandle) -> tauri::PhysicalPosition<f64> {
    if let Ok(Some(m)) = app.primary_monitor() {
        let p = m.position(); let s = m.size();
        return tauri::PhysicalPosition::new(p.x as f64 + s.width as f64 * 0.5, p.y as f64 + 48.0);
    }
    tauri::PhysicalPosition::new(240.0, 48.0)
}

fn build_broker_command(app: &tauri::AppHandle) -> Result<Command, String> {
    let resource = app.path().resource_dir().map_err(|e| e.to_string())?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_dir = exe.parent().ok_or("Executable folder unavailable")?.to_owned();
    let mut node = exe_dir.join(if cfg!(windows) { "aiu-node.exe" } else { "aiu-node" });
    let mut script = resource.join("backend/broker.mjs");
    if cfg!(debug_assertions) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        if !node.exists() {
            node = root.join(if cfg!(windows) {
                "binaries/aiu-node-x86_64-pc-windows-msvc.exe"
            } else if cfg!(target_os = "linux") {
                if cfg!(target_arch = "aarch64") { "binaries/aiu-node-aarch64-unknown-linux-gnu" } else { "binaries/aiu-node-x86_64-unknown-linux-gnu" }
            } else if cfg!(target_arch = "aarch64") {
                "binaries/aiu-node-aarch64-apple-darwin"
            } else {
                "binaries/aiu-node-x86_64-apple-darwin"
            });
        }
        if !script.exists() { script = root.join("../out/backend/broker.mjs"); }
    }
    let mut command = Command::new(node);
    let directory = profile_directory();
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let _ = archive_startup_log(&directory);
    let diagnostic = std::fs::File::create(directory.join("broker-startup.log")).map_err(|e| e.to_string())?;
    command.arg(runtime_path(script)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::from(diagnostic));
    for arg in std::env::args().skip(1) {
        if let Some(profile) = arg.strip_prefix("--profile=") { command.env("AIU_PROFILE", profile); }
        if arg == "--offline" { command.env("AIU_OFFLINE", "1"); }
    }
    command.env("AIU_VERSION", env!("CARGO_PKG_VERSION"));
    command.env("AIU_HOST_EXE", runtime_path(exe.clone()));
    #[cfg(target_os = "linux")]
    {
        if let Some(appimage) = std::env::var("APPIMAGE").ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty() && std::path::Path::new(v).is_file()) {
            command.env("AIU_HOST_EXE", &appimage);
            let bundled_mcp = exe_dir.join("aiu-mcp");
            if bundled_mcp.is_file() {
                let staged_mcp = directory.join("bin/aiu-mcp");
                if stage_binary(&bundled_mcp, &staged_mcp).is_ok() { command.env("AIU_MCP_EXE", staged_mcp); }
            }
        }
    }
    if sandboxed_install(&runtime_path(exe)) { command.env("AIU_SANDBOXED_INSTALL", "1"); }
    #[cfg(target_os = "macos")] {
        let old = std::env::var("PATH").unwrap_or_default();
        let home = std::env::var("HOME").unwrap_or_default();
        command.env("PATH", format!("{}:/opt/homebrew/bin:/usr/local/bin:{}/.local/bin:{}/.cargo/bin:{}", exe_dir.display(), home, home, old));
    }
    #[cfg(target_os = "linux")] {
        let old = std::env::var("PATH").unwrap_or_default();
        let home = std::env::var("HOME").unwrap_or_default();
        let mut parts = vec![exe_dir.display().to_string()];
        if !home.is_empty() { parts.push(format!("{}/.local/bin", home)); parts.push(format!("{}/.cargo/bin", home)); }
        parts.extend(["/usr/local/bin".into(), "/snap/bin".into()]);
        if !old.is_empty() { parts.push(old); }
        command.env("PATH", parts.join(":"));
    }
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    Ok(command)
}

/// Read Antigravity 2.40+'s unified OAuth credential from Windows Credential Manager
/// (`gemini:antigravity-unified`) without user prompts so closed-app quota refresh uses
/// the active Hub account instead of a stale legacy IDE `state.vscdb`.
#[cfg(windows)]
fn read_antigravity_unified_token() -> Result<String, String> {
    use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};
    let target: Vec<u16> = "gemini:antigravity-unified\0".encode_utf16().collect();
    let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) };
    if ok == 0 || cred.is_null() {
        return Ok(String::new());
    }
    let text = unsafe {
        let len = (*cred).CredentialBlobSize as usize;
        let ptr = (*cred).CredentialBlob;
        let result = if ptr.is_null() || len == 0 {
            String::new()
        } else {
            let bytes = std::slice::from_raw_parts(ptr, len);
            String::from_utf8_lossy(bytes).trim_end_matches('\0').to_owned()
        };
        CredFree(cred as *const core::ffi::c_void);
        result
    };
    Ok(text)
}

#[cfg(not(windows))]
fn read_antigravity_unified_token() -> Result<String, String> {
    Ok(String::new())
}

fn handle_native_frame(app: &tauri::AppHandle, frame: &Value, native_id: Value) -> Value {
    let value = frame["value"].as_str().unwrap_or("");
    let result = match frame["native"].as_str().unwrap_or("") {
        "mcp-supervisor" => serde_json::from_str::<Value>(value).map_err(|_| "Invalid supervisor handshake".to_string()).and_then(|info| { *app.state::<SupervisorControl>().0.lock().map_err(|_| "Supervisor unavailable")? = Some(info); Ok(Value::Null) }),
        "protect" => crypt(value, false).map(Value::String),
        "unprotect" => crypt(value, true).map(Value::String),
        "antigravity-token" => read_antigravity_unified_token().map(Value::String),
        "notify" => app.notification().builder().title("AI Usage").body(value).show().map(|_| Value::Null).map_err(|e| e.to_string()),
        "open-url" => app.opener().open_url(value, None::<&str>).map(|_| Value::Null).map_err(|e| e.to_string()),
        "launch-terminal" => {
            #[cfg(target_os = "macos")]
            { Command::new("/usr/bin/open").args(["-a", "Terminal", value]).status().map_err(|_| "Unable to open Terminal".to_string()).and_then(|status| if status.success() { Ok(Value::Null) } else { Err("Unable to open Terminal".into()) }) }
            #[cfg(target_os = "linux")]
            { launch_linux_terminal(value).map(|_| Value::Null) }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            { Err("Native terminal handoff is only available on macOS and Linux".into()) }
        },
        "desktop-read" | "desktop-apply" | "desktop-restore" => desktop_with_elevation(frame["native"].as_str().unwrap(), value),
        "autostart" => {
            #[cfg(target_os = "linux")]
            { linux_autostart(app, value == "true").map(|_| Value::Null) }
            #[cfg(not(target_os = "linux"))]
            {
                let result = if value == "true" { app.autolaunch().enable() } else { app.autolaunch().disable() };
                result.map(|_| Value::Null).map_err(|e| e.to_string())
            }
        },
        "quit-app" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                handle.exit(0);
            });
            Ok(Value::Null)
        },
        _ => Err("Unknown native operation".into())
    };
    match result { Ok(v) => json!({"nativeId": native_id, "result": v}), Err(e) => json!({"nativeId": native_id, "error": e}) }
}

fn start_broker(app: &tauri::AppHandle) -> Result<Arc<Broker>, Box<dyn std::error::Error>> {
    let broker = Broker::new(app.clone());
    broker.spawn_now().map_err(std::io::Error::other)?;
    Ok(broker)
}

fn main() {
    if let Some(file) = std::env::args().find_map(|a| a.strip_prefix("--desktop-policy-file=").map(str::to_owned)) {
        let output = std::env::args().find_map(|a| a.strip_prefix("--desktop-policy-result=").map(str::to_owned));
        let result = (|| -> Result<(), String> {
            let text = std::fs::read_to_string(&file).map_err(|_| "Protected request unavailable")?;
            let request: Value = serde_json::from_str(&text).map_err(|_| "Invalid request")?;
            let method = request["method"].as_str().unwrap_or("");
            if !["desktop-apply", "desktop-restore"].contains(&method) { return Err("Invalid policy operation".into()); }
            let value = crypt(request["protected"].as_str().ok_or("Missing protected request")?, true)?;
            let expected = crypt(request["protectedExpected"].as_str().ok_or("Missing expected policy")?, true)?;
            let current = desktop_policy("desktop-read", "")?;
            if current.as_str() != Some(expected.as_str()) { return Err("Desktop policy changed while Windows approval was pending".into()); }
            desktop_policy(method, &value)?;
            Ok(())
        })();
        let status = match &result { Ok(_) => json!({"ok": true}), Err(error) => json!({"ok": false, "error": error}) };
        if let Some(output) = output { let _ = std::fs::write(output, status.to_string()); }
        let _ = std::fs::remove_file(file);
        std::process::exit(if result.is_ok() { 0 } else { 1 });
    }
    if let Some(reference) = std::env::args().find_map(|a| a.strip_prefix("--credential-ref=").map(str::to_owned)) {
        let profile = std::env::args().find_map(|a| a.strip_prefix("--profile=").map(str::to_owned));
        let result = (|| -> Result<String, String> {
            let directory = profile.ok_or("Credential profile missing")?;
            if reference.is_empty() { return Ok(String::new()); }
            let data = std::fs::read_to_string(std::path::Path::new(&directory).join("vault.json")).map_err(|_| "Vault unavailable")?;
            let vault: Value = serde_json::from_str(&data).map_err(|_| "Vault invalid")?;
            crypt(vault[reference].as_str().ok_or("Credential unavailable")?, true)
        })();
        match result { Ok(secret) => { let _ = writeln!(std::io::stdout(), "{}", secret); }, Err(_) => std::process::exit(1) }
        return;
    }
    // Upgrade helpers pass credentials through a private pipe, never argv or files.
    if std::env::args().any(|a|a=="--vault-import-stdin") {
        let result=(|| -> Result<usize,String> {
            use std::io::Read;
            let mut payload=String::new();std::io::stdin().take(16*1024*1024+1).read_to_string(&mut payload).map_err(|_|"Migration input unavailable")?;
            if payload.len()>16*1024*1024{return Err("Migration input too large".into())}
            let credentials:Value=serde_json::from_str(&payload).map_err(|_|"Invalid migration input")?;
            let entries=credentials.as_object().ok_or("Invalid migration credentials")?;
            if entries.len()>256{return Err("Too many migration credentials".into())}
            let mut vault=serde_json::Map::new();
            for (reference,value) in entries {if reference.is_empty()||reference.len()>128||!reference.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'||b==b'_'||b==b'.'){return Err("Invalid credential reference".into())}
                let secret=value.as_str().ok_or("Invalid migration credential")?;if secret.len()>128000{return Err("Migration credential too large".into())}
                vault.insert(reference.clone(),Value::String(crypt(secret,false)?));
            }
            let directory=profile_directory();std::fs::create_dir_all(&directory).map_err(|_|"Migration directory unavailable")?;
            let temp=directory.join("vault-migration.tmp");std::fs::write(&temp,Value::Object(vault).to_string()).map_err(|_|"Cannot stage migrated vault")?;
            #[cfg(unix)]{use std::os::unix::fs::PermissionsExt;std::fs::set_permissions(&temp,std::fs::Permissions::from_mode(0o600)).map_err(|_|"Cannot protect migrated vault")?;}
            std::fs::rename(&temp,directory.join("vault.json")).map_err(|_|"Cannot replace migrated vault")?;
            Ok(entries.len())
        })();
        match result {Ok(count)=>{println!("{}",json!({"migrated":count}));return},Err(error)=>{eprintln!("{}",error);std::process::exit(1)}}
    }
    #[cfg(windows)]
    if escape_package_sandbox() { return; }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _| if second_launch_wants_window(&argv) { open_window(app) }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::Builder::new().args(["--hidden"]).build())
        .invoke_handler(tauri::generate_handler![mcp_control, rpc, backend_status, restart_broker, pick_folder, pick_json_file, open_path, open_dashboard, popover_anchor, show_popover, resize_popover, hide_popover, finish_close_popover])
        .on_window_event(|window, event| {
            if window.label() == "quota-popover" {
                if matches!(event, tauri::WindowEvent::Focused(false)) { begin_close_popover(window.app_handle(), true); }
                return;
            }
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if let (Ok(size), Ok(position), Ok(scale)) = (window.inner_size(), window.outer_position(), window.scale_factor()) {
                    let directory = profile_directory(); let _ = std::fs::create_dir_all(&directory);
                    let value = json!({"width": size.width as f64 / scale, "height": size.height as f64 / scale, "x": position.x, "y": position.y, "maximized": window.is_maximized().unwrap_or(false)});
                    let _ = std::fs::write(directory.join("window.json"), value.to_string());
                }
            }
            #[cfg(target_os = "macos")]
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) { leave_dock(window.app_handle()); }
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            { app.set_activation_policy(tauri::ActivationPolicy::Accessory); app.set_dock_visibility(false); }
            app.manage(SupervisorControl::default());
            app.manage(TrayQuotaLines::default());
            app.manage(PopoverState::default());
            let broker = start_broker(app.handle())?;
            app.manage(broker);
            // Only the primary instance reaches setup, so the Explorer hidden flag is read here.
            let start_hidden = std::env::args().any(|a| a == "--hidden") | take_hidden_flag();
            let menu = tray_menu(app.handle(), &[])?;
            TrayIconBuilder::with_id("main").icon(app.default_window_icon().unwrap().clone()).tooltip(format!("AI Usage v{} · quotas and agent sync", env!("CARGO_PKG_VERSION")))
                .menu(&menu).show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, position, rect, .. } = event {
                        #[cfg(target_os = "macos")] toggle_popover(tray.app_handle(), position, Some(rect));
                        #[cfg(not(target_os = "macos"))] { let _ = (position, rect); open_window(tray.app_handle()); }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => open_window(app),
                    id if id.starts_with("quota-") => {
                        let position = app.cursor_position().unwrap_or_else(|_| fallback_popover_position(app));
                        toggle_popover(app, position, None);
                    },
                    "quit" => app.exit(0),
                    "stop-mcps" | "resume-mcps" => {
                        let action=if event.id.as_ref()=="stop-mcps" { "stop" } else { "resume" };
                        let app=app.clone();
                        tauri::async_runtime::spawn_blocking(move || { let _=supervisor_control(&app, action, "*"); });
                    },
                    id => {
                        let app = app.clone();
                        let method = match id { "sync" => "manager:sync", "refresh-quota" => "quota:refresh", _ => "scan:full" };
                        tauri::async_runtime::spawn(async move { let broker = app.state::<Arc<Broker>>(); let _ = broker.request(method, Value::Null).await; });
                    }
                }).build(app)?;
            refresh_tray_quotas(app.handle().clone());
            if !start_hidden {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let broker = handle.state::<Arc<Broker>>();
                    let settings = broker.request("settings:get", Value::Null).await.unwrap_or(Value::Null);
                    if !settings["startMinimized"].as_bool().unwrap_or(false) { open_window(&handle); }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!()).expect("Unable to initialize AI Usage")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &event { api.prevent_exit(); }
            // Clicking the Dock icon (while it is shown) opens the window instead of doing nothing.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event { open_window(app); }
            if let tauri::RunEvent::Exit = event {
                let broker = app.state::<Arc<Broker>>();
                broker.shutdown();
            }
        });
}
