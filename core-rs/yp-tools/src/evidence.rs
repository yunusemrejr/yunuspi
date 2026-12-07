//! What the done checks record about reading and changing documents
//! (`core/guardian/guardian-prose.js`).

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 16 * 1024;
const MAX_CHANGED_BYTES: usize = 1024;

static RISK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?-u:\b)(?:tests?|testing|build|lint|typecheck|compile|security|authentication|authorization|permission|policy|configuration|config|deploy|release|production|behavior|behaviour|runtime|api|algorithm|refactor|implement|migration|requirements?|contracts?|vulnerabilit[0-9A-Za-z_]*|regression|integration|pytest|vitest|jest|shellcheck|password|secret|credentials?|tokens?|must|shall|ports?|firewall|encryption)(?-u:\b)")
        .expect("constant pattern")
});
static CODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^ {4}|^\t|[`~]{3}|`|[{}<>=;]|://|(?-u:\b)[0-9A-Za-z_$.]+\(|^\s*(?:\$\s|#!|(?:npm|pnpm|yarn|node|python[23]?|bash|sh|sudo|curl|wget|git|ssh|rm|cp|mv|chmod|chown|export|set|echo|printf|env|sed|awk|perl|tee|find|SELECT|INSERT|UPDATE|DELETE)\s)|^\s*\.\.\s+[0-9A-Za-z_-]+::")
        .expect("constant pattern")
});

pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn document(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ["md", "rst", "txt"].contains(&ext.to_ascii_lowercase().as_str()))
}

fn bounded(text: &str) -> bool {
    text.len() <= MAX_BYTES && text.split('\n').count() <= 200
}

/// Whether every line the byte range touches is ordinary prose.
fn prose(text: &str, from: usize, to: usize) -> bool {
    let (mut fence, mut literal, mut at) = (None, false, 0);
    for line in text.split('\n') {
        let end = at + line.len();
        let start = line.trim_start();
        let marker = ['`', '~']
            .into_iter()
            .find(|mark| start.chars().take_while(|ch| ch == mark).count() >= 3);
        if let Some(mark) = marker {
            fence = if fence == Some(mark) {
                None
            } else {
                fence.or(Some(mark))
            };
        }
        let indented = line.starts_with(char::is_whitespace) && !start.is_empty();
        if end >= from
            && at <= to
            && (fence.is_some()
                || marker.is_some()
                || (literal && indented)
                || CODE.is_match(line)
                || RISK.is_match(line))
        {
            return false;
        }
        if !start.is_empty() && !line.starts_with(char::is_whitespace) {
            literal = line.ends_with("::");
        }
        at = end + 1;
    }
    true
}

pub fn read(path: &Path, text: &str, complete: bool) -> Option<Value> {
    (document(path) && complete && bounded(text)).then(|| {
        json!({
            "path": path.to_string_lossy(),
            "hash": sha256_hex(text),
            "complete": true,
            "bytes": text.len(),
            "plain": prose(text, 0, text.len()),
        })
    })
}

/// Bytes shared at the start of two texts, ending on a character.
fn common(a: impl Iterator<Item = char>, b: impl Iterator<Item = char>) -> usize {
    a.zip(b)
        .take_while(|(left, right)| left == right)
        .map(|(ch, _)| ch.len_utf8())
        .sum()
}

pub fn mutation(path: &Path, before: Option<&str>, after: &str) -> Option<Value> {
    if !document(path) || !bounded(after) || before.is_some_and(|text| !bounded(text)) {
        return None;
    }
    let (changed, prose_only) = match before {
        None => (
            after.len(),
            after.len() <= MAX_CHANGED_BYTES && prose(after, 0, after.len()),
        ),
        Some(before) => {
            let start = common(before.chars(), after.chars());
            let tail = common(before[start..].chars().rev(), after[start..].chars().rev());
            let (old_end, new_end) = (before.len() - tail, after.len() - tail);
            let changed = old_end - start + new_end - start;
            let plain = changed > 0
                && changed <= MAX_CHANGED_BYTES
                && prose(before, start, old_end)
                && prose(after, start, new_end);
            (changed, plain)
        }
    };
    Some(json!({
        "path": path.to_string_lossy(),
        "hash": sha256_hex(after),
        "changedBytes": changed,
        "proseOnly": prose_only,
        "rewrite": before.is_none(),
    }))
}
