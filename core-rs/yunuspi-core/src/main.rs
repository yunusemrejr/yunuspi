//! `yunuspi-core`: the agent core as a program, with print and RPC front ends.
//!
//! Extensions do not run here yet. Command safety lives in them, so the program only
//! starts when the caller says it knows that.

mod args;
mod config;
mod desktop;
mod output;
mod print;
mod prompt;
mod rpc;
mod session;

use std::process::ExitCode;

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
    stop_commands_on_signal()?;
    let session = session::Session::start(&args)?;
    let discard = session.discarded_folder();
    let code = match args.mode {
        Mode::Rpc => rpc::serve(session).await,
        Mode::Text | Mode::Json => print::run(session, args.mode, args.messages).await,
    };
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
