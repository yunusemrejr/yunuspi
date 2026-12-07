//! The real model stream and tools behind the loop's traits.

mod ai;
mod tools;

pub use ai::{AiStream, Credentials};
pub use tools::builtin_tools;
