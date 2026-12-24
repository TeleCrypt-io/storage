use crate::{
    output::{Context, Error, Result},
    profile::{Profile, private_metadata, sync_dir},
};
use std::{
    fs::{File, OpenOptions},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    time::{Duration, Instant},
};

pub struct ProfileLock {
    _file: File,
}

impl ProfileLock {
    pub fn acquire(profile: &Profile, timeout: Duration) -> Result<Self> {
        let path = profile.path(".lock");
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)
        {
            Ok(f) => {
                sync_dir(&profile.dir)?;
                f
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&path)
                .context("cannot open profile lock")?,
            Err(_) => return Err(Error::new("cannot create profile lock")),
        };
        private_metadata(&path, false)?;
        let start = Instant::now();
        loop {
            // SAFETY: the descriptor stays open in ProfileLock for the entire command.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                profile.validate_tree()?;
                return Ok(Self { _file: file });
            }
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if error.kind() != std::io::ErrorKind::WouldBlock {
                return Err(Error::new("cannot lock profile"));
            }
            if start.elapsed() >= timeout {
                return Err(Error::code(
                    "profile is busy; retry after the current command finishes",
                    "PROFILE_BUSY",
                ));
            }
            std::thread::sleep(
                Duration::from_millis(25).min(timeout.saturating_sub(start.elapsed())),
            );
        }
    }
}
