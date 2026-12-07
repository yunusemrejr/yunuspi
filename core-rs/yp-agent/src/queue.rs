//! Steering and follow-up queues.

use std::sync::Arc;

use crate::message::Message;

/// Asked again at delivery; `false` drops the message.
pub type CanDeliver = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QueueMode {
    All,
    #[default]
    OneAtATime,
}

#[derive(Clone)]
struct Entry {
    id: u64,
    message: Message,
    interrupt: bool,
    can_deliver: Option<CanDeliver>,
}

impl Entry {
    fn wanted(&self) -> bool {
        self.can_deliver.as_ref().is_none_or(|check| check())
    }
}

/// A batch offered to the loop; it leaves the queue only when consumed.
pub(crate) struct Selection {
    first: u64,
    entries: Vec<Entry>,
}

#[derive(Default)]
pub(crate) struct Queue {
    entries: Vec<Entry>,
    pub mode: QueueMode,
    next_id: u64,
}

impl Queue {
    pub fn new(mode: QueueMode) -> Self {
        Self {
            mode,
            ..Self::default()
        }
    }

    pub fn push(&mut self, message: Message, interrupt: bool, can_deliver: Option<CanDeliver>) {
        self.next_id += 1;
        self.entries.push(Entry {
            id: self.next_id,
            message,
            interrupt,
            can_deliver,
        });
    }

    fn prune(&mut self) {
        self.entries.retain(Entry::wanted);
    }

    pub fn has_items(&mut self) -> bool {
        self.prune();
        !self.entries.is_empty()
    }

    pub fn has_interrupt(&mut self) -> bool {
        self.prune();
        self.entries.iter().any(|entry| entry.interrupt)
    }

    fn batch(&self) -> usize {
        match self.mode {
            QueueMode::All => self.entries.len(),
            QueueMode::OneAtATime => self.entries.len().min(1),
        }
    }

    pub fn select(&mut self) -> Option<(Vec<Message>, Selection)> {
        self.prune();
        let first = self.entries.first()?.id;
        let entries = self.entries[..self.batch()].to_vec();
        let messages = entries.iter().map(|entry| entry.message.clone()).collect();
        Some((messages, Selection { first, entries }))
    }

    /// Nothing when the queue was cleared after the selection was made.
    pub fn consume(&mut self, selection: Selection) -> Vec<Message> {
        if self.entries.first().map(|entry| entry.id) != Some(selection.first) {
            return Vec::new();
        }
        let count = selection.entries.len().min(self.entries.len());
        self.entries.drain(..count);
        let wanted = selection.entries.into_iter().filter(Entry::wanted);
        wanted.map(|entry| entry.message).collect()
    }

    pub fn drain(&mut self) -> Vec<Message> {
        self.prune();
        let count = self.batch();
        self.entries
            .drain(..count)
            .map(|entry| entry.message)
            .collect()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn messages(&self) -> Vec<Message> {
        self.entries
            .iter()
            .map(|entry| entry.message.clone())
            .collect()
    }
}
