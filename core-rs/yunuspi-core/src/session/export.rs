//! The `export_html` command.

use std::path::PathBuf;

use serde_json::Map;
use yp_export::Theme;
use yp_protocol::SessionEntry;

use super::{Session, lock};
use crate::export::{destination, terminal_background};

impl Session {
    /// This session as an HTML page at `output`, or in the working folder; the page's path. The
    /// theme is the `theme` setting, as the JavaScript core shows it.
    pub fn export_html(&self, output: Option<&str>) -> Result<PathBuf, String> {
        let theme = Theme::from_setting(
            self.runtime.config.settings["theme"].as_str(),
            &self.agent_dir().join("themes"),
            terminal_background().as_deref(),
        );
        let (html, file) = {
            let store = lock(&self.state.store);
            if store.entries().next().is_none() {
                return Err("Nothing to export yet - start a conversation first".to_owned());
            }
            let none = Map::new();
            let header = store.header().map_or(&none, |header| header.fields());
            let html = yp_export::render(
                header,
                store.entries().map(SessionEntry::fields),
                store.leaf_id(),
                &theme,
            );
            (html, store.path().to_path_buf())
        };
        yp_export::write(&destination(output, &file, self.cwd()), &html, Some(&file))
            .map_err(|error| error.to_string())
    }
}
