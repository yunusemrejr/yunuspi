//! Writing the page: privately, in one step, and never over the session it came from.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Export output must not overwrite the source session")]
    OverwritesSource,
    #[error("cannot {action} {}: {source}", path.display())]
    Io {
        action: &'static str,
        path: PathBuf,
        source: io::Error,
    },
}

fn io_error(action: &'static str, path: &Path) -> impl FnOnce(io::Error) -> Error {
    let path = path.to_path_buf();
    move |source| Error::Io {
        action,
        path,
        source,
    }
}

fn absolute(path: &Path) -> Result<PathBuf, Error> {
    std::path::absolute(path).map_err(io_error("resolve", path))
}

/// Where the path really leads, if it exists: a link to the source is the source.
fn canonical(path: &Path) -> Result<PathBuf, Error> {
    match fs::canonicalize(path) {
        Ok(real) => Ok(real),
        Err(_) => absolute(path),
    }
}

fn private_directories() -> DirBuilder {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
}

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

/// Replaces `target` with `contents`: the folder is made when it is missing (mode 0700), the file
/// is written to a private scratch folder beside it (mode 0600) and moved into place, so a reader
/// sees the old file or the new one. `source`, the session being exported, is never replaced.
/// Returns the absolute path written.
pub fn write(target: &Path, contents: &str, source: Option<&Path>) -> Result<PathBuf, Error> {
    let target = absolute(target)?;
    if let Some(source) = source
        && canonical(&target)? == canonical(source)?
    {
        return Err(Error::OverwritesSource);
    }
    let folder = target
        .parent()
        .map_or_else(|| target.clone(), Path::to_path_buf);
    private_directories()
        .create(&folder)
        .map_err(io_error("create", &folder))?;
    let scratch = folder.join(format!(
        ".session-export-{}",
        &Uuid::new_v4().simple().to_string()[..8]
    ));
    private_directories()
        .create(&scratch)
        .map_err(io_error("create", &scratch))?;
    let result = (|| {
        let file = scratch.join("export");
        private_file()
            .open(&file)
            .and_then(|mut held| held.write_all(contents.as_bytes()))
            .map_err(io_error("write", &file))?;
        fs::rename(&file, &target).map_err(io_error("replace", &target))
    })();
    let cleanup = fs::remove_dir_all(&scratch).map_err(io_error("remove", &scratch));
    result.and(cleanup).map(|()| target)
}
