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
    if let Err(err) = real_main().await {
        eprintln!("error: {err:#}");
        std::process::exit(1);
    }
}

async fn real_main() -> Result<()> {
    let cli = Cli::parse();
    init_tracing(&cli.log_level);

    let paths = resolve_paths(cli.config_dir.as_deref(), cli.data_dir.as_deref());

    match cli.command {
        Commands::Serve(args) => commands::serve::run(&paths, args).await,
        Commands::Run(args) => commands::run::run(&paths, args).await,
        Commands::Mcp { command } => commands::mcp::run(&paths, command).await,
        Commands::Export(args) => commands::export::run(&paths, args),
        Commands::Sessions(args) => commands::sessions::run(&paths, args),
        Commands::Init(args) => commands::init::run(&paths, args),
        Commands::ImportPi(args) => commands::import_pi::run(&paths, args),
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
