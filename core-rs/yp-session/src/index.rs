//! The tree over a list of records: ids, the leaf, labels, branches.

use std::collections::HashMap;

use yp_protocol::{EntryBody, EntryKind, SessionEntry};

use crate::Error;

#[derive(Debug, Default)]
pub struct Index {
    by_id: HashMap<String, usize>,
    leaf: Option<String>,
    /// Target id to label text and the time it was set.
    labels: HashMap<String, (String, String)>,
}

#[derive(Debug)]
pub struct TreeNode<'a> {
    pub entry: &'a SessionEntry,
    /// Positions in [`Tree::nodes`], oldest first.
    pub children: Vec<usize>,
    pub label: Option<&'a str>,
    pub label_timestamp: Option<&'a str>,
}

/// A flat tree, so that a very long session cannot overflow the stack.
#[derive(Debug)]
pub struct Tree<'a> {
    pub nodes: Vec<TreeNode<'a>>,
    pub roots: Vec<usize>,
}

/// The records of a session without its header. A recovered cost that belongs to another
/// session is left out.
pub(crate) fn visible<'a>(
    entries: &'a [SessionEntry],
    session_id: &'a str,
) -> impl Iterator<Item = &'a SessionEntry> {
    entries.iter().filter(move |entry| {
        entry.kind() != EntryKind::Session
            && entry
                .recovered_for_session()
                .is_none_or(|owner| owner == session_id)
    })
}

impl Index {
    pub fn build(entries: &[SessionEntry]) -> Self {
        let mut index = Self::default();
        for (position, entry) in entries.iter().enumerate() {
            index.add(position, entry);
        }
        index
    }

    /// Records the entry at `position`. It becomes the leaf unless it is accounting only.
    pub(crate) fn add(&mut self, position: usize, entry: &SessionEntry) {
        if entry.kind() == EntryKind::Session {
            return;
        }
        if let Some(id) = entry.id() {
            self.by_id.insert(id.to_owned(), position);
        }
        if !entry.is_accounting_only() {
            self.leaf = entry.id().map(str::to_owned);
        }
        if let EntryBody::Label {
            target_id: Some(target),
            label,
        } = entry.body()
        {
            match label.filter(|label| !label.is_empty()) {
                Some(label) => {
                    let time = entry.timestamp().unwrap_or_default();
                    self.labels
                        .insert(target.to_owned(), (label.to_owned(), time.to_owned()));
                }
                None => {
                    self.labels.remove(target);
                }
            }
        }
    }

    pub(crate) fn set_leaf(&mut self, leaf: Option<String>) {
        self.leaf = leaf;
    }

    pub fn leaf_id(&self) -> Option<&str> {
        self.leaf.as_deref()
    }

    pub fn position(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.by_id.contains_key(id)
    }

    pub fn label(&self, id: &str) -> Option<&str> {
        self.labels.get(id).map(|(label, _)| label.as_str())
    }

    /// The path from the root to `from`, or to the leaf. An unknown id gives an empty path.
    pub fn branch<'a>(
        &self,
        entries: &'a [SessionEntry],
        from: Option<&str>,
    ) -> Result<Vec<&'a SessionEntry>, Error> {
        let mut path = Vec::new();
        let mut next = from.or(self.leaf_id()).and_then(|id| self.position(id));
        while let Some(position) = next {
            if path.len() > self.by_id.len() {
                return Err(Error::Cycle);
            }
            let entry = &entries[position];
            path.push(entry);
            next = entry.parent_id().and_then(|id| self.position(id));
        }
        path.reverse();
        Ok(path)
    }

    /// Every entry of the session as a tree. Entries whose parent is missing are roots.
    pub fn tree<'a>(&'a self, entries: &'a [SessionEntry]) -> Tree<'a> {
        let mut nodes = Vec::new();
        let mut node_of = HashMap::new();
        for entry in entries {
            if entry.kind() == EntryKind::Session || entry.is_accounting_only() {
                continue;
            }
            let label = entry.id().and_then(|id| self.labels.get(id));
            if let Some(id) = entry.id() {
                node_of.insert(id, nodes.len());
            }
            nodes.push(TreeNode {
                entry,
                children: Vec::new(),
                label: label.map(|(text, _)| text.as_str()),
                label_timestamp: label.map(|(_, time)| time.as_str()),
            });
        }
        let mut roots = Vec::new();
        for position in 0..nodes.len() {
            let entry = nodes[position].entry;
            let parent = entry
                .parent_id()
                .filter(|parent| Some(*parent) != entry.id())
                .and_then(|parent| node_of.get(parent).copied());
            match parent {
                Some(parent) => nodes[parent].children.push(position),
                None => roots.push(position),
            }
        }
        // ISO timestamps of one format sort as text.
        let times: Vec<_> = nodes.iter().map(|node| node.entry.timestamp()).collect();
        for node in &mut nodes {
            node.children.sort_by_key(|child| times[*child]);
        }
        Tree { nodes, roots }
    }
}
