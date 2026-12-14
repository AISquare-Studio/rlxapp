//! The agents' dashboard tools: a local MCP server on stdin and stdout (docs/architecture.md
//! "Agent tools"). It runs in the app's own executable, started by an agent (Claude Code) as
//! `<the app's executable> mcp`: no window, no webview and no Tauri runtime, no
//! network port, and no process but the read-only rlx listing that says which fleet agent is
//! calling ([`identity`]).
//!
//! It opens the dashboards store the app uses (the same dir, by the same rules: [`store_dir`])
//! and writes it as that agent, under the store's lock, so the app and any number of these
//! servers can write at once and nothing is lost. The app notices the writes and shows them. It
//! never makes the store's file or its dir: only the app does, and while there is none, every
//! call that reads or writes the store is refused.
//!
//! The protocol is the official Rust MCP SDK's (rmcp), over stdio.

pub mod identity;
pub mod tools;

use crate::dashboards::{self, Dashboards, store};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use tokio::sync::oneshot;
use tools::{Refusal, TOOLS, Tools};

/// The server's name, as `claude mcp add` registers it and the agent sees it.
pub const SERVER_NAME: &str = "rlx-dashboards";

/// What the agent reads first: what the tools are for, in a few lines.
const INSTRUCTIONS: &str = "rlx dashboards: the person's dashboards in the rlx app. Search the built-in widgets (catalog_search), make and arrange dashboards and widgets, and push data to widgets you made. A widget showing your own data is declarative with source {\"kind\": \"pushed\"}: create it (spec_validate first helps), then widget_push_data. You can't delete anything: request_delete_dashboard and request_discard_widget only ask, and the person decides in the app. Every change says who made it.";

/// The store's dir, as the app resolves it: [`dashboards::DIR_VAR`] in a debug or test build,
/// else the app's data dir ([`dashboards::data_dir`]).
pub fn store_dir() -> Option<PathBuf> {
    dashboards::dir_override().or_else(dashboards::data_dir)
}

/// One tool call for the worker: the tool, its input, and where its answer goes (`None`: no
/// tool by that name).
struct Call {
    name: String,
    args: Map<String, Value>,
    answer: oneshot::Sender<Option<Result<Value, Refusal>>>,
}

/// The server. The tools run off the protocol's thread (a write waits on the store's lock), on
/// one worker that takes the calls in the order they arrive, so calls an agent sends without
/// waiting for each answer apply in the order it sent them.
#[derive(Clone)]
pub struct Server {
    calls: mpsc::Sender<Call>,
}

impl Server {
    pub fn new(tools: Tools) -> Self {
        let (calls, queue) = mpsc::channel::<Call>();
        // It ends with the server (when every sender is gone). In a debug or test build, a call
        // that panics answers nothing (the agent gets an internal error) and the worker goes on
        // to the next; a release build aborts on a panic, and the agent sees the server close.
        let _ = std::thread::Builder::new()
            .name("rlx-mcp-tools".into())
            .spawn(move || {
                for call in queue {
                    let answered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        tools.call(&call.name, &call.args)
                    }));
                    if let Ok(answer) = answered {
                        let _ = call.answer.send(answer);
                    }
                }
            });
        Self { calls }
    }
}

/// tools/list's entries.
pub fn tool_list() -> Vec<Tool> {
    TOOLS
        .iter()
        .map(|def| {
            let schema = match (def.schema)() {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            let mut hints = ToolAnnotations::new();
            hints.read_only_hint = Some(def.read_only);
            // Nothing here deletes: the deletes are requests.
            hints.destructive_hint = Some(false);
            hints.open_world_hint = Some(false);
            Tool::new(def.name, def.description, Arc::new(schema)).with_annotations(hints)
        })
        .collect()
}

/// A tool's answer as MCP carries it: the JSON as text (what the agent reads) and as structured
/// content; a refusal as a tool error whose text is the sentence, as it is, with its code.
pub fn result(answer: Result<Value, Refusal>) -> CallToolResult {
    match answer {
        Ok(value) => {
            let mut out = CallToolResult::success(vec![ContentBlock::text(value.to_string())]);
            out.structured_content = Some(value);
            out
        }
        Err(refusal) => {
            let mut out = CallToolResult::error(vec![ContentBlock::text(refusal.message.clone())]);
            out.structured_content =
                Some(json!({ "code": refusal.code, "message": refusal.message }));
            out
        }
    }
}

impl ServerHandler for Server {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(SERVER_NAME, env!("CARGO_PKG_VERSION")))
            .with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(tool_list()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // Queued before anything here waits: rmcp starts one task per request in the order the
        // requests arrive, and this one-thread runtime first runs them in that order, so the
        // worker takes the calls in arrival order.
        let (answer, answered) = oneshot::channel();
        let call = Call {
            name: request.name.to_string(),
            args: request.arguments.unwrap_or_default(),
            answer,
        };
        let failed = || ErrorData::internal_error("That tool call failed inside rlx.", None);
        self.calls.send(call).map_err(|_| failed())?;
        let answer = answered.await.map_err(|_| failed())?;
        match answer {
            Some(answer) => Ok(result(answer).into()),
            None => Err(ErrorData::invalid_params(
                format!("There's no tool called {}.", request.name),
                None,
            )),
        }
    }
}

/// `rlx mcp`: serves the tools on stdin and stdout until the agent closes them. Returns the
/// process's exit code.
pub fn main() -> i32 {
    let Some(dir) = store_dir() else {
        eprintln!("rlx mcp: no app data dir on this system");
        return 1;
    };
    // Never sets an unreadable file aside, and never makes the file: both are the app's.
    let store = Dashboards::open_for_tools(dir, Box::new(store::unix_ms));
    let server = Server::new(Tools::new(store, identity::Identity::from_env()));
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        eprintln!("rlx mcp: couldn't start");
        return 1;
    };
    runtime.block_on(async {
        match server.serve(rmcp::transport::stdio()).await {
            Ok(running) => {
                let _ = running.waiting().await;
                0
            }
            Err(error) => {
                eprintln!("rlx mcp: {error}");
                1
            }
        }
    })
}
