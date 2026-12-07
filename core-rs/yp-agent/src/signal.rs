//! The abort signal of one run, shared by the model stream, the hooks and the tools.

use std::sync::Arc;

use tokio::sync::watch;

#[derive(Clone)]
pub struct Aborter(Arc<watch::Sender<bool>>);

#[derive(Clone, Debug)]
pub struct Signal(watch::Receiver<bool>);

pub fn abort_pair() -> (Aborter, Signal) {
    let (sender, receiver) = watch::channel(false);
    (Aborter(Arc::new(sender)), Signal(receiver))
}

impl Aborter {
    pub fn abort(&self) {
        self.0.send_replace(true);
    }
}

impl Signal {
    pub fn is_aborted(&self) -> bool {
        *self.0.borrow()
    }

    /// Resolves on abort; never resolves once the aborter is gone without having aborted.
    pub async fn aborted(&self) {
        let mut receiver = self.0.clone();
        if receiver.wait_for(|aborted| *aborted).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}
