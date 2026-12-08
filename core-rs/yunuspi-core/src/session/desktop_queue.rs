//! The desktop app's queued messages: each is saved as it is queued, a close saves what still
//! waits, and a saved message the app sends again keeps its id (`recoverDesktopQueue`,
//! `_saveQueuedDesktopInput` and `reserveDesktopInput` in `agent-session.js`).

use std::collections::HashSet;
use std::path::Path;

use serde_json::{Value, json};
use uuid::Uuid;
use yp_agent::Message;

use super::{Session, State, lock};
use crate::recovery::{self, Recovery, Saved};

/// A message that came in through `prompt` and waits in a queue.
struct Waiting {
    message: Message,
    saved: Saved,
    /// It was saved by an earlier close, so it is marked rather than removed once it is settled.
    from_earlier_batch: bool,
}

/// A saved message the model has not been given yet, by what the model will be given.
struct Awaited {
    message: Message,
    id: String,
    from_earlier_batch: bool,
}

#[derive(Default)]
pub(super) struct DesktopQueue {
    /// Messages that came in through `prompt` and wait in a queue, oldest first.
    waiting: Vec<Waiting>,
    /// Saved messages queued or sent again and not yet answered or delivered.
    reserved: HashSet<String>,
    /// The same messages by what the model will be given, so their delivery is noticed.
    awaited: Vec<Awaited>,
    /// A close that found nothing to save; asked again, it gets the same answer.
    emptied: Option<String>,
}

impl DesktopQueue {
    /// A queued message has started, so it is no longer waiting.
    pub(super) fn started(&mut self, message: &Value) {
        if let Some(at) = self
            .waiting
            .iter()
            .position(|held| *held.message == *message)
        {
            self.waiting.remove(at);
        }
    }

    /// The id of a saved message that the model has now been given, and whether an earlier batch
    /// held it.
    pub(super) fn delivered(&mut self, message: &Value) -> Option<(String, bool)> {
        let at = self
            .awaited
            .iter()
            .position(|held| *held.message == *message)?;
        let held = self.awaited.remove(at);
        self.reserved.remove(&held.id);
        Some((held.id, held.from_earlier_batch))
    }
}

impl State {
    /// The files that keep this session's queued messages for the app.
    pub(super) fn recovery(&self) -> Result<Recovery, String> {
        let store = lock(&self.store);
        let folder = store.path().parent().unwrap_or(Path::new(""));
        Recovery::new(folder, store.session_id(), self.persisted)
    }

    /// Whether a saved message is already in the transcript.
    fn in_transcript(&self, id: &str) -> bool {
        let store = lock(&self.store);
        store.entries().any(|entry| {
            let message = entry.fields().get("message");
            message.is_some_and(|message| message["desktopInputId"] == id)
        })
    }
}

impl Session {
    /// Queues a message that came in through `prompt`. In a desktop session it is first saved as a
    /// batch of its own, so a crash loses nothing, and kept so that a close can save it with the
    /// rest. `sent` is the text and images the app sent, before any extension changed them;
    /// `saved` is the id of a saved message being sent again, which it keeps and which needs no
    /// new batch, so one that is saved again is not listed twice. If saving fails nothing is queued.
    pub fn queue_prompt(
        &self,
        follow_up: bool,
        prompt: Message,
        sent: (&str, Option<&Value>),
        saved: Option<&str>,
    ) -> Result<(), String> {
        if self.for_desktop() {
            let (text, images) = recovery::payload(sent.0, sent.1)?;
            let from_earlier_batch = saved.is_some();
            let id = saved.map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
            let kept = Saved {
                id: id.clone(),
                follow_up,
                text,
                images,
            };
            if !from_earlier_batch {
                self.state
                    .recovery()?
                    .write(&id, std::slice::from_ref(&kept))?;
            }
            let mut queue = lock(&self.state.desktop_queue);
            if !from_earlier_batch {
                queue.reserved.insert(id.clone());
                queue.awaited.push(Awaited {
                    message: prompt.clone(),
                    id,
                    from_earlier_batch,
                });
            }
            queue.waiting.push(Waiting {
                message: prompt.clone(),
                saved: kept,
                from_earlier_batch,
            });
        }
        self.queue(follow_up, prompt);
        Ok(())
    }

    /// Saves the queued messages for the app as the batch `id`, then empties the queue and stops
    /// the run, so nothing queued goes out after it was saved. If saving fails nothing changes.
    pub fn recover_queue(&self, id: &str) -> Result<Value, String> {
        recovery::check_id(id)?;
        let receipt = |count: usize| json!({ "id": id, "count": count });
        if lock(&self.state.desktop_queue).emptied.as_deref() == Some(id) {
            return Ok(receipt(0));
        }
        let recovery = self.state.recovery()?;
        if let Some(count) = recovery.existing(id)? {
            return Ok(receipt(count));
        }
        // Steering first, then follow-ups, each in the order it was queued.
        let saved: Vec<Saved> = {
            let queue = lock(&self.state.desktop_queue);
            [false, true]
                .into_iter()
                .flat_map(|follow_up| {
                    queue
                        .waiting
                        .iter()
                        .map(|held| &held.saved)
                        .filter(move |saved| saved.follow_up == follow_up)
                })
                .cloned()
                .collect()
        };
        let count = recovery.write(id, &saved)?;
        if count == 0 {
            lock(&self.state.desktop_queue).emptied = Some(id.to_owned());
        }
        // The batches written as each message was queued stay: the app lists a message once.
        self.release_waiting();
        self.empty_queue();
        self.abort();
        Ok(receipt(count))
    }

    /// The app took the queued messages back, so they are not to be recovered: each batch saved
    /// for the queue is removed, each message sent again is marked. If that fails the queue stays.
    pub(super) fn forget_waiting(&self) -> Result<(), String> {
        let waiting: Vec<(String, bool)> = lock(&self.state.desktop_queue)
            .waiting
            .iter()
            .map(|held| (held.saved.id.clone(), held.from_earlier_batch))
            .collect();
        if !waiting.is_empty() {
            let recovery = self.state.recovery()?;
            for (id, from_earlier_batch) in &waiting {
                recovery.settle(id, *from_earlier_batch)?;
            }
        }
        self.release_waiting();
        Ok(())
    }

    /// The waiting messages are no longer pending, whatever became of their files.
    fn release_waiting(&self) {
        let mut queue = lock(&self.state.desktop_queue);
        let waiting = std::mem::take(&mut queue.waiting);
        for held in waiting {
            queue.reserved.remove(&held.saved.id);
            queue.awaited.retain(|awaited| awaited.id != held.saved.id);
        }
    }

    /// What became of a saved message the app numbered: `delivered`, `pending` or `missing`.
    pub fn input_status(&self, id: &str) -> Result<&'static str, String> {
        let recovery = self.state.recovery()?;
        if recovery.delivered(id)? {
            return Ok("delivered");
        }
        if self.state.in_transcript(id) {
            // The transcript is enough when the receipt cannot be written.
            if let Err(error) = recovery.mark_delivered(id) {
                eprintln!(
                    "The saved message {id} is delivered but its receipt was not written: {error}"
                );
            }
            return Ok("delivered");
        }
        let pending = lock(&self.state.desktop_queue).reserved.contains(id);
        Ok(if pending { "pending" } else { "missing" })
    }

    /// Takes a saved message the app sends again, unless it was taken or delivered already; then
    /// the status is returned instead.
    pub fn reserve_input(&self, id: &str) -> Result<Option<&'static str>, String> {
        match self.input_status(id)? {
            "missing" => {
                lock(&self.state.desktop_queue)
                    .reserved
                    .insert(id.to_owned());
                Ok(None)
            }
            status => Ok(Some(status)),
        }
    }

    /// The sent-again message `id` will reach the model as `prompt`.
    pub fn resend(&self, id: &str, prompt: &Message) {
        lock(&self.state.desktop_queue).awaited.push(Awaited {
            message: prompt.clone(),
            id: id.to_owned(),
            from_earlier_batch: true,
        });
    }

    /// The sent-again message was refused before it started, so the app may send it again.
    pub fn release_input(&self, id: &str) {
        let mut queue = lock(&self.state.desktop_queue);
        queue.reserved.remove(id);
        queue.awaited.retain(|held| held.id != id);
    }

    /// An extension handled the sent-again message, so it is delivered without a turn.
    pub fn finish_input(&self, id: &str) -> Result<(), String> {
        self.state.recovery()?.mark_delivered(id)?;
        self.release_input(id);
        self.recorder
            .emit(&json!({ "type": "desktop_input_delivered", "recoveryMessageId": id }));
        Ok(())
    }
}
