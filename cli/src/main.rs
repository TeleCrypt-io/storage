mod files;
mod keysafe;
mod lock;
mod media;
mod oidc;
mod output;
mod profile;
mod register;
mod session;
mod vault;

use clap::{Args, Parser, Subcommand, ValueEnum};
use output::{Context, Error, Result};
use profile::Profile;
use serde_json::{Value, json};
use session::Opened;
use std::{future::Future, path::PathBuf, time::Duration};

#[derive(Parser)]
#[command(
    name = "telecrypt-io",
    version,
    about = "Encrypted Matrix vaults",
    disable_help_subcommand = true
)]
struct Cli {
    #[arg(long, global = true, help = "Print JSON results and errors")]
    json: bool,
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Register an account through MAS public registration and email verification
    Register(RegisterArgs),
    /// Manage the Matrix session, Decryption Key Safe, vaults, and files
    Storage {
        #[command(subcommand)]
        command: Storage,
    },
}
#[derive(Args)]
struct RegisterArgs {
    #[arg(long)]
    homeserver: String,
    #[arg(long)]
    server_name: String,
    #[arg(long)]
    email: String,
    #[arg(long)]
    credentials_file: PathBuf,
    #[arg(long)]
    username: Option<String>,
    #[arg(long)]
    email_code: Option<String>,
}
#[derive(Subcommand)]
enum Storage {
    Login {
        #[arg(long)]
        homeserver: String,
        #[arg(long)]
        server_name: String,
        #[arg(long)]
        no_browser: bool,
    },
    Whoami,
    Logout {
        #[arg(long)]
        abandon_unconfirmed_recovery_key: bool,
        #[arg(long)]
        abandon_inaccessible_uploads: bool,
        #[arg(long)]
        local: bool,
    },
    KeySafe {
        #[command(subcommand)]
        command: KeySafe,
    },
    Vault {
        #[command(subcommand)]
        command: Vault,
    },
    File {
        #[command(subcommand)]
        command: FileCommand,
    },
}
#[derive(Subcommand)]
enum KeySafe {
    Setup {
        #[arg(long)]
        output: Option<PathBuf>,
    },
    ConfirmSaved,
    Restore {
        #[arg(long)]
        key_stdin: bool,
    },
}
#[derive(Clone, Copy, ValueEnum)]
enum Role {
    Viewer,
    Editor,
    Owner,
}
impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Editor => "editor",
            Self::Owner => "owner",
        }
    }
}
#[derive(Subcommand)]
enum Vault {
    Create {
        name: String,
    },
    List,
    Rename {
        vault_id: String,
        name: String,
    },
    Delete {
        vault_id: String,
    },
    Share {
        vault_id: String,
        user_id: String,
        #[arg(long, value_enum, default_value = "viewer")]
        role: Role,
    },
    Join {
        vault_id: String,
    },
    Members {
        vault_id: String,
    },
    Unshare {
        vault_id: String,
        user_id: String,
    },
}
#[derive(Subcommand)]
enum FileCommand {
    Upload {
        vault_id: String,
        path: PathBuf,
        #[arg(long)]
        name: Option<String>,
    },
    PendingUploads,
    CleanupUpload {
        vault_id: String,
        media_id: String,
        event_id: Option<String>,
    },
    List {
        vault_id: String,
    },
    Download {
        vault_id: String,
        file_id: String,
        dest_path: PathBuf,
    },
    Rename {
        vault_id: String,
        file_id: String,
        name: String,
    },
    Delete {
        vault_id: String,
        file_id: String,
    },
}

async fn run(cli: Cli, profile: &Profile) -> Result<Value> {
    match cli.command {
        Command::Register(o) => {
            register::run(
                profile,
                register::Options {
                    homeserver: o.homeserver,
                    server_name: o.server_name,
                    email: o.email,
                    credentials_file: o.credentials_file,
                    username: o.username,
                    email_code: o.email_code,
                },
            )
            .await
        }
        Command::Storage {
            command:
                Storage::Login {
                    homeserver,
                    server_name,
                    no_browser,
                },
        } => {
            let session = oidc::login(profile, homeserver, server_name, no_browser).await?;
            let opened = Opened::open_with_sync(profile, false).await?;
            let status = keysafe::status(&opened).await;
            opened.close().await?;
            Ok(
                json!({"userId":session.user_id,"deviceId":session.device_id,"homeserver":session.homeserver,"keySafe":status?}),
            )
        }
        Command::Storage {
            command:
                Storage::Logout {
                    abandon_unconfirmed_recovery_key,
                    abandon_inaccessible_uploads,
                    local,
                },
        } => {
            let _ = (
                abandon_unconfirmed_recovery_key,
                abandon_inaccessible_uploads,
                local,
            );
            unreachable!("logout is handled across runtime shutdown")
        }
        Command::Storage {
            command:
                Storage::File {
                    command: FileCommand::PendingUploads,
                },
        } => Ok(json!({"uploads":files::receipts(profile)?})),
        Command::Storage { command } => {
            let local_ready = keysafe::local(profile)?.ready;
            let initial_sync = local_ready
                && !matches!(
                    command,
                    Storage::KeySafe {
                        command: KeySafe::Restore { .. }
                    }
                );
            let mut opened = Opened::open_with_sync(profile, initial_sync).await?;
            let result = async {
                match command {
                    Storage::Whoami => Ok(json!({"userId":opened.session.user_id,"deviceId":opened.session.device_id,"homeserver":opened.session.homeserver,"keySafe":keysafe::status(&opened).await?})),
                    Storage::KeySafe { command } => match command {
                        KeySafe::Setup { output } => keysafe::setup(&opened, output.as_deref()).await,
                        KeySafe::ConfirmSaved => keysafe::confirm(&opened).await,
                        KeySafe::Restore { key_stdin } => keysafe::restore(&opened, key_stdin).await,
                    },
                    Storage::Vault { command } => {
                        keysafe::require_ready(&opened).await?;
                        match command {
                            Vault::Create { name } => vault::create(&opened, &name).await,
                            Vault::List => vault::list(&opened).await,
                            Vault::Rename { vault_id, name } => vault::rename(&opened, &vault_id, &name).await,
                            Vault::Delete { vault_id } => vault::delete(&opened, &vault_id).await,
                            Vault::Share { vault_id, user_id, role } => vault::share(&opened, &vault_id, &user_id, role.as_str()).await,
                            Vault::Join { vault_id } => vault::join(&opened, &vault_id).await,
                            Vault::Members { vault_id } => vault::members(&opened, &vault_id).await,
                            Vault::Unshare { vault_id, user_id } => vault::unshare(&opened, &vault_id, &user_id).await,
                        }
                    }
                    Storage::File { command } => {
                        keysafe::require_ready(&opened).await?;
                        match command {
                            FileCommand::Upload { vault_id, path, name } => files::upload(&mut opened, &vault_id, &path, name.as_deref()).await,
                            FileCommand::CleanupUpload { vault_id, media_id, event_id } => files::cleanup(&mut opened, &vault_id, &media_id, event_id.as_deref()).await,
                            FileCommand::List { vault_id } => files::list(&opened, &vault_id).await,
                            FileCommand::Download { vault_id, file_id, dest_path } => files::download(&mut opened, &vault_id, &file_id, &dest_path).await,
                            FileCommand::Rename { vault_id, file_id, name } => files::rename(&opened, &vault_id, &file_id, &name).await,
                            FileCommand::Delete { vault_id, file_id } => files::delete(&mut opened, &vault_id, &file_id).await,
                            FileCommand::PendingUploads => unreachable!(),
                        }
                    }
                    Storage::Login { .. } | Storage::Logout { .. } => unreachable!(),
                }
            }.await;
            let close = opened.close().await;
            finish_command(result, close)
        }
    }
}

fn finish_command(result: Result<Value>, close: Result<()>) -> Result<Value> {
    match (result, close) {
        (Err(error), _) => Err(error),
        (Ok(committed), Err(close_err)) => Err(Error::partial(
            &close_err.to_string(),
            json!({"code":"CLOSE_AFTER_COMMIT","committed":committed}),
        )),
        (Ok(value), Ok(())) => Ok(value),
    }
}

async fn with_deadline<T>(
    deadline: Duration,
    operation: impl Future<Output = Result<T>>,
) -> Result<T> {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .context("cannot install signal handler")?;
    tokio::select! {
        result = tokio::time::timeout(deadline, operation) => result.context("command timed out; retain this profile and inspect pending uploads before retrying")?,
        _ = tokio::signal::ctrl_c() => Err(Error::new("command interrupted; retain this profile and inspect pending uploads")),
        _ = term.recv() => Err(Error::new("command terminated; retain this profile and inspect pending uploads")),
    }
}

fn execute(cli: Cli, profile: &Profile) -> Result<Value> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot create async runtime")?;
    if let Command::Storage {
        command:
            Storage::Logout {
                abandon_unconfirmed_recovery_key,
                abandon_inaccessible_uploads,
                local,
            },
    } = &cli.command
    {
        let prepared = runtime.block_on(with_deadline(
            Duration::from_secs(120),
            session::prepare_logout(
                profile,
                *abandon_unconfirmed_recovery_key,
                *abandon_inaccessible_uploads,
                *local,
            ),
        ));
        // Stop every SDK background task and database handle before reading
        // the latest persisted tokens and attempting remote revocation.
        runtime.shutdown_timeout(Duration::from_secs(5));
        if prepared? {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .context("cannot create logout runtime")?;
            let result = runtime.block_on(with_deadline(Duration::from_secs(120), async {
                session::revoke(profile, &oidc::http()?).await
            }));
            runtime.shutdown_timeout(Duration::from_secs(5));
            result?;
        }
        return Ok(json!({"loggedOut":true}));
    }
    let deadline = if matches!(
        cli.command,
        Command::Register(_)
            | Command::Storage {
                command: Storage::Login { .. }
                    | Storage::File {
                        command: FileCommand::Upload { .. } | FileCommand::Download { .. }
                    }
            }
    ) {
        900
    } else {
        120
    };
    let result = runtime.block_on(with_deadline(
        Duration::from_secs(deadline),
        run(cli, profile),
    ));
    // Keep the OS lock until all command runtime tasks have stopped.
    runtime.shutdown_timeout(Duration::from_secs(5));
    result
}

fn main() {
    let json_mode = std::env::args_os().any(|a| a == "--json");
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(e)
            if matches!(
                e.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ) =>
        {
            if json_mode {
                let _ = output::print(&json!({"help":e.to_string()}), true);
            } else {
                let _ = e.print();
            }
            return;
        }
        Err(_) => {
            report(
                &Error::new("invalid command or arguments; use --help"),
                json_mode,
            );
            std::process::exit(2);
        }
    };
    // SAFETY: set once, before spawning threads or starting the SDK; all SQLite
    // files and temporary state inherit private permissions from their creation.
    unsafe {
        libc::umask(0o077);
    }
    let selected = Profile::selected().and_then(|profile| {
        let lock = lock::ProfileLock::acquire(&profile, Duration::from_secs(5))?;
        Ok((profile, lock))
    });
    let (profile, _lock) = match selected {
        Ok(selected) => selected,
        Err(error) => {
            report(&error, json_mode);
            std::process::exit(1);
        }
    };
    match execute(cli, &profile).and_then(|value| output::print(&value, json_mode)) {
        Ok(()) => {}
        Err(error) => {
            report(&error, json_mode);
            std::process::exit(1);
        }
    }
}

fn report(error: &Error, json_mode: bool) {
    if json_mode {
        eprintln!("{}", error.json());
    } else {
        eprintln!("Error: {error}");
        if error.details != json!({}) {
            eprintln!("{}", error.details);
        }
    }
}

#[cfg(test)]
mod tests;
