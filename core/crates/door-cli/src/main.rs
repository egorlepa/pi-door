mod cli;
mod commands;
mod config;

#[cfg(test)]
mod tests;

use anyhow::Result;
use clap::Parser;
use cli::{Cli, Commands, resolve_paths};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    match real_main().await {
        Ok(0) => {}
        Ok(code) => std::process::exit(code),
        Err(err) => {
            eprintln!("error: {err:#}");
            std::process::exit(1);
        }
    }
}

async fn real_main() -> Result<i32> {
    let cli = Cli::parse();
    init_tracing(&cli.log_level);

    let paths = resolve_paths(cli.config_dir.as_deref(), cli.data_dir.as_deref());

    match cli.command {
        Commands::Serve(args) => {
            let restart_requested = commands::serve::run(&paths, args).await?;
            Ok(if restart_requested {
                door_proto::RESTART_EXIT_CODE
            } else {
                0
            })
        }
        Commands::Restart(args) => {
            commands::restart::run(&paths, args).await?;
            Ok(0)
        }
        Commands::Run(args) => {
            commands::run::run(&paths, args).await?;
            Ok(0)
        }
        Commands::Nodes(args) => {
            commands::nodes::run(&paths, args).await?;
            Ok(0)
        }
        Commands::Mcp { command } => {
            commands::mcp::run(&paths, command).await?;
            Ok(0)
        }
        Commands::Export(args) => {
            commands::export::run(&paths, args)?;
            Ok(0)
        }
        Commands::Sessions(args) => {
            commands::sessions::run(&paths, args)?;
            Ok(0)
        }
        Commands::Init(args) => {
            commands::init::run(&paths, args)?;
            Ok(0)
        }
        Commands::ImportPi(args) => {
            commands::import_pi::run(&paths, args)?;
            Ok(0)
        }
    }
}

fn init_tracing(level: &str) {
    let filter = EnvFilter::try_new(level).unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_target(false)
        .try_init();
}
