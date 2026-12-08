//! The desktop app's queued messages: what is saved when it closes the session, and what
//! happens when it sends a saved message again (`recoverDesktopQueue` and `reserveDesktopInput`
//! in `agent-session.js`).

use std::collections::HashSet;
use std::path::Path;

use serde_json::{Value, json};
use uuid::Uuid;
use yp_agent::Message;

use super::{Session, State, lock};
use crate::recovery::{self, Recovery, Saved};

#[derive(Default)]
pub(super) struct DesktopQueue {
    /// Messages that came in through `prompt` and wait in a queue, oldest first.
    waiting: Vec<(Message, Saved)>,
    /// Saved messages sent again and not yet answered or delivered.
    reserved: HashSet<String>,
    /// The sent-again messages by what the model will be given, so their delivery is noticed.
    resent: Vec<(Message, String)>,
    /// A close that found nothing to save; asked again, it gets the same answer.
    emptied: Option<String>,
}

impl DesktopQueue {
    /// A queued message has started, so it is no longer waiting.
    pub(super) fn started(&mut self, message: &Value) {
        if let Some(at) = self.waiting.iter().position(|(held, _)| **held == *message) {
            self.waiting.remove(at);
        }
    }

    /// The id of a sent-again message that the model has now been given.
    pub(super) fn delivered(&mut self, message: &Value) -> Option<String> {
        let at = self
            .resent
            .iter()
            .position(|(held, _)| **held == *message)?;
        let (_, id) = self.resent.remove(at);
        self.reserved.remove(&id);
        Some(id)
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
    /// Queues a message that came in through `prompt`. In a desktop session it is also kept so
    /// that a close can save it. `sent` is the text and images the app sent, before any
    /// extension changed them; `saved` is the id of a saved message being sent again, which it
    /// keeps, so one that is saved again is not listed twice.
    pub fn queue_prompt(
        &self,
        follow_up: bool,
        prompt: Message,
        sent: (&str, Option<&Value>),
        saved: Option<&str>,
    ) -> Result<(), String> {
        if self.for_desktop() {
            let (text, images) = recovery::payload(sent.0, sent.1)?;
            let id = saved.map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
            let kept = Saved {
                id,
                follow_up,
                text,
                images,
            };
            lock(&self.state.desktop_queue)
                .waiting
                .push((prompt.clone(), kept));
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
                        .map(|(_, saved)| saved)
                        .filter(move |saved| saved.follow_up == follow_up)
                })
                .cloned()
                .collect()
        };
        let count = recovery.write(id, &saved)?;
        if count == 0 {
            lock(&self.state.desktop_queue).emptied = Some(id.to_owned());
        }
        self.clear_queue();
        self.abort();
        Ok(receipt(count))
    }

    /// Forgets the messages waiting to be saved, because the app took them back.
    pub(super) fn forget_waiting(&self) {
        lock(&self.state.desktop_queue).waiting.clear();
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
        lock(&self.state.desktop_queue)
            .resent
            .push((prompt.clone(), id.to_owned()));
    }

    /// The sent-again message was refused before it started, so the app may send it again.
    pub fn release_input(&self, id: &str) {
        let mut queue = lock(&self.state.desktop_queue);
        queue.reserved.remove(id);
        queue.resent.retain(|(_, held)| held != id);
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
