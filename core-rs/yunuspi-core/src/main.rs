//! `yunuspi-core`: the agent core as a program, with print and RPC front ends.
//!
//! Extensions run in a Node process, the extension host, which the program starts unless
//! `--no-extensions` is given. Command safety lives in them.

mod args;
mod config;
mod current;
mod desktop;
mod export;
mod host;
mod output;
mod port;
mod print;
mod prompt;
mod recovery;
mod rpc;
mod rpc_ui;
mod session;

use std::process::ExitCode;
use std::rc::Rc;

use tokio::task::LocalSet;

use args::Mode;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<ExitCode, String> {
    let args = args::parse(std::env::args().skip(1))?;
    if let Some(input) = &args.export {
        let path = export::from_file(input, args.messages.first().map(String::as_str))
            .map_err(|error| format!("Error: {error}"))?;
        println!("Exported to: {}", path.display());
        return Ok(ExitCode::SUCCESS);
    }
    stop_commands_on_signal()?;
    // The host's pipe and the front ends run as local tasks.
    LocalSet::new().run_until(serve(args)).await
}

async fn serve(args: args::Args) -> Result<ExitCode, String> {
    let mut session = session::Session::start(&args)?;
    let discard = session.discarded_folder();
    let port = session.port();
    let link = if args.no_extensions {
        None
    } else {
        let link = host::start(&args, &session).await?;
        session.attach_host(Rc::clone(&link));
        Some(link)
    };
    let current = current::Current::new(session);
    current.ui().set_rpc(args.mode == Mode::Rpc);
    if let Some(link) = &link {
        current::serve_host(&current, link);
        current.get().begin_host().await?;
    }
    let code = match args.mode {
        Mode::Rpc => rpc::serve(Rc::clone(&current)).await,
        Mode::Text | Mode::Json => print::run(&current, args.mode, args.messages).await,
    };
    // Before the host goes: a catalog request it never answers must not hold anything up.
    current.get().stop_catalog_refresh();
    drop(current);
    if let Some(link) = link {
        link.shutdown(&port).await;
    }
    yp_tools::kill_running_commands();
    if let Some(folder) = discard
        && let Err(error) = std::fs::remove_dir_all(&folder)
    {
        eprintln!("Could not remove {}: {error}", folder.display());
    }
    code
}

/// A killed core must not leave the commands its tools started.
fn stop_commands_on_signal() -> Result<(), String> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        for (kind, code) in [
            (SignalKind::hangup(), 129),
            (SignalKind::interrupt(), 130),
            (SignalKind::terminate(), 143),
        ] {
            let mut stream = signal(kind).map_err(|error| error.to_string())?;
            tokio::spawn(async move {
                stream.recv().await;
                yp_tools::kill_running_commands();
                std::process::exit(code);
            });
        }
    }
    Ok(())
}
