use crate::output::{Context, Error, Result};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct Profile {
    pub dir: PathBuf,
}

pub fn private_metadata(path: &Path, directory: bool) -> Result<fs::Metadata> {
    let m = fs::symlink_metadata(path).context("cannot inspect private profile state")?;
    check_metadata(&m, directory)?;
    Ok(m)
}

fn check_metadata(m: &fs::Metadata, directory: bool) -> Result<()> {
    // SAFETY: geteuid has no preconditions or side effects.
    let uid = unsafe { libc::geteuid() };
    if m.uid() != uid
        || m.mode() & 0o7777 != if directory { 0o700 } else { 0o600 }
        || (directory && !m.is_dir())
        || (!directory && !m.is_file())
    {
        return Err(Error::new(
            "unsafe private state: expected current ownership, no symlink, and mode 0700 directory / 0600 file",
        ));
    }
    Ok(())
}

pub fn private_dir(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(Error::new("profile path must be absolute"));
    }
    // Check existing components before creating anything through the path.
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(Error::new("profile path contains a symlink"));
            }
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(Error::new("cannot inspect profile path")),
        }
    }
    if !path.exists() {
        let parent = path
            .parent()
            .ok_or_else(|| Error::new("invalid profile path"))?;
        if !parent.exists() {
            private_dir(parent)?;
        }
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .or_else(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    Ok(())
                } else {
                    Err(e)
                }
            })
            .context("cannot create private profile directory")?;
        sync_dir(parent)?;
    }
    private_metadata(path, true)?;
    Ok(())
}

pub fn sync_dir(path: &Path) -> Result<()> {
    File::open(path)
        .and_then(|f| f.sync_all())
        .context("cannot sync parent directory")
}

pub fn new_private_file(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .context("cannot create new private file (existing files are never overwritten)")?;
    f.write_all(data)
        .and_then(|()| f.sync_all())
        .context("cannot flush private file")?;
    sync_dir(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )
}

pub fn install_download(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).context("cannot create download temporary file")?;
    tmp.write_all(data)
        .and_then(|()| tmp.as_file().sync_all())
        .context("cannot flush download")?;
    tmp.persist_noclobber(path).map_err(|_| {
        Error::new("cannot install download: destination already exists or is inaccessible")
    })?;
    sync_dir(parent)
}

impl Profile {
    pub fn selected() -> Result<Self> {
        let dir = match std::env::var_os("TELECRYPT_IO_STORAGE_HOME") {
            Some(path) => PathBuf::from(path),
            None => PathBuf::from(
                std::env::var_os("HOME").ok_or_else(|| Error::new("HOME is not set"))?,
            )
            .join(".telecrypt-io/storage"),
        };
        Self::open(dir)
    }

    pub fn open(dir: PathBuf) -> Result<Self> {
        private_dir(&dir)?;
        Ok(Self { dir })
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn reject_managed_output_path(&self, path: &Path) -> Result<()> {
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .context("cannot inspect working directory")?
                .join(path)
        };
        let normalized = normalize_lexical(&candidate);
        let profile_dir = normalize_lexical(&self.dir);
        if normalized == profile_dir || normalized.starts_with(profile_dir.join("db")) {
            return Err(Error::new(
                "output path cannot target CLI-managed profile storage",
            ));
        }
        if normalized.parent() == Some(profile_dir.as_path())
            && let Some(name) = normalized.file_name().and_then(|n| n.to_str())
            && Self::is_owned_file(name)
        {
            return Err(Error::new(
                "output path cannot collide with a CLI-managed profile file",
            ));
        }
        Ok(())
    }

    fn is_owned_file(name: &str) -> bool {
        matches!(
            name,
            "session.json"
                | "key-safe.json"
                | "backup-pending.json"
                | "logout.json"
                | "oidc-clients.json"
                | ".lock"
        ) || (name.starts_with("upload-") && name.ends_with(".json"))
    }

    pub fn validate_tree(&self) -> Result<()> {
        fn check_dir_recursive(dir: &Path) -> Result<()> {
            private_metadata(dir, true)?;
            for entry in fs::read_dir(dir).context("cannot inspect profile directory")? {
                let entry = entry.context("cannot inspect profile entry")?;
                let m = match fs::symlink_metadata(entry.path()) {
                    Ok(m) => m,
                    // SQLite may remove a journal or WAL during shutdown.
                    // A disappeared entry has no remaining state to validate.
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => return Err(Error::new("cannot inspect profile entry")),
                };
                if m.is_dir() {
                    check_dir_recursive(&entry.path())?;
                } else {
                    check_metadata(&m, false)?;
                }
            }
            Ok(())
        }
        private_metadata(&self.dir, true)?;
        for entry in fs::read_dir(&self.dir).context("cannot inspect profile directory")? {
            let entry = entry.context("cannot inspect profile entry")?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name == "db" {
                check_dir_recursive(&entry.path())?;
            } else if Self::is_owned_file(&name) {
                match fs::symlink_metadata(entry.path()) {
                    Ok(m) => check_metadata(&m, false)?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => return Err(Error::new("cannot inspect profile entry")),
                }
            }
        }
        Ok(())
    }

    pub fn read<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let path = self.path(name);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => {
                private_metadata(&path, false)?;
            }
        }
        let mut f = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)
            .context("cannot open private profile file")?;
        let mut bytes = Vec::new();
        f.read_to_end(&mut bytes)
            .context("cannot read private profile file")?;
        serde_json::from_slice(&bytes)
            .map(Some)
            .context("invalid private profile data")
    }

    pub fn write(&self, name: &str, value: &impl Serialize) -> Result<()> {
        let path = self.path(name);
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                private_metadata(&path, false)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::new("cannot inspect private profile file")),
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir)
            .context("cannot create atomic profile write")?;
        serde_json::to_writer(&mut tmp, value).context("cannot encode private profile data")?;
        tmp.write_all(b"\n")
            .and_then(|()| tmp.as_file().sync_all())
            .context("cannot flush private profile data")?;
        tmp.persist(path)
            .map_err(|_| Error::new("cannot install private profile data"))?;
        sync_dir(&self.dir)
    }

    pub fn remove(&self, name: &str) -> Result<()> {
        let path = self.path(name);
        if fs::symlink_metadata(&path).is_ok() {
            private_metadata(&path, false)?;
            fs::remove_file(path).context("cannot remove private profile file")?;
            sync_dir(&self.dir)?;
        }
        Ok(())
    }

    pub fn clear_after_logout(&self) -> Result<()> {
        self.validate_tree()?;
        for name in ["session.json", "key-safe.json", "backup-pending.json"] {
            let path = self.path(name);
            if fs::symlink_metadata(&path).is_ok() {
                fs::remove_file(path)
                    .context("remote logout succeeded; local cleanup failed; retry logout")?;
            }
        }
        for entry in fs::read_dir(&self.dir).context("cannot read profile for cleanup")? {
            let entry = entry.context("cannot inspect profile for cleanup")?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with("upload-") && name.ends_with(".json") {
                fs::remove_file(entry.path())
                    .context("remote logout succeeded; local cleanup failed; retry logout")?;
            }
        }
        let db = self.path("db");
        if fs::symlink_metadata(&db).is_ok() {
            fs::remove_dir_all(db)
                .context("remote logout succeeded; local cleanup failed; retry logout")?;
        }
        sync_dir(&self.dir)?;
        self.remove("logout.json")
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    let mut suffix = Vec::new();
    let mut probe = normalized.clone();
    while !probe.exists() {
        if let Some(name) = probe.file_name() {
            suffix.push(name.to_os_string());
            if !probe.pop() {
                break;
            }
        } else {
            break;
        }
    }
    if let Ok(mut resolved) = fs::canonicalize(&probe) {
        for part in suffix.into_iter().rev() {
            resolved.push(part);
        }
        resolved
    } else {
        normalized
    }
}
