//! A session as one HTML page, for `--export` and the `export_html` command. What the page
//! holds and how it looks come from `yp-export`; this module finds the session and the file.

use std::path::{Path, PathBuf};

use yp_export::Theme;
use yp_protocol::SessionEntry;
use yp_session::Snapshot;
use yp_tools::resolve_literal;

/// `COLORFGBG`, which a terminal sets to say whether its background is light.
pub fn terminal_background() -> Option<String> {
    std::env::var("COLORFGBG").ok()
}

/// Where the page goes: `output` if given, else `yunuspi-session-<session file name>.html` in
/// the working folder.
pub fn destination(output: Option<&str>, session_file: &Path, cwd: &Path) -> PathBuf {
    match output.filter(|path| !path.is_empty()) {
        Some(path) => resolve_literal(path, cwd),
        None => {
            let name = session_file
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            let name = name
                .strip_suffix(".jsonl")
                .filter(|rest| !rest.is_empty())
                .unwrap_or(&name);
            cwd.join(format!("yunuspi-session-{name}.html"))
        }
    }
}

/// `yunuspi --export <session file> [page]`: the file as it is, an older format upgraded in
/// memory only, in the theme that suits the terminal. Returns the page written.
pub fn from_file(input: &str, output: Option<&str>) -> Result<PathBuf, String> {
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let input = resolve_literal(input, &cwd);
    if !input.exists() {
        return Err(format!("File not found: {}", input.display()));
    }
    let snapshot = Snapshot::read(&input)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("Session file is empty or invalid: {}", input.display()))?;
    let header = snapshot
        .header()
        .map(|header| header.fields())
        .ok_or_else(|| format!("Session file is empty or invalid: {}", input.display()))?;
    let theme = Theme::for_terminal(terminal_background().as_deref());
    let html = yp_export::render(
        header,
        snapshot.entries().map(SessionEntry::fields),
        snapshot.leaf_id(),
        &theme,
    );
    yp_export::write(&destination(output, &input, &cwd), &html, Some(&input))
        .map_err(|error| error.to_string())
}
