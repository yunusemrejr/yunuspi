//! The line diff of the `diff` npm package (Myers, same tie breaks) and the two renderings
//! `edit` returns: a numbered display diff and a unified patch.

/// Wholesale replacements can outgrow this edit distance; one block then covers the change.
const MAX_DISTANCE: usize = 256;
const CONTEXT: usize = 4;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Same,
    Added,
    Removed,
}

struct Part<'a> {
    kind: Kind,
    lines: Vec<&'a str>,
}

/// Lines with their newline.
fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

#[derive(Clone, Copy)]
struct Step {
    count: usize,
    kind: Kind,
    previous: Option<usize>,
}

#[derive(Clone, Copy)]
struct Path {
    old: isize,
    last: Option<usize>,
}

struct Search<'a> {
    old: &'a [&'a str],
    new: &'a [&'a str],
    steps: Vec<Step>,
}

impl Search<'_> {
    fn push(&mut self, count: usize, kind: Kind, previous: Option<usize>) -> Option<usize> {
        self.steps.push(Step {
            count,
            kind,
            previous,
        });
        Some(self.steps.len() - 1)
    }

    fn extend(&mut self, path: Path, old_step: isize, kind: Kind) -> Path {
        let last = match path.last.map(|at| self.steps[at]) {
            Some(step) if step.kind == kind => self.push(step.count + 1, kind, step.previous),
            _ => self.push(1, kind, path.last),
        };
        Path {
            old: path.old + old_step,
            last,
        }
    }

    /// Follows equal lines and returns the new position.
    fn common(&mut self, path: &mut Path, diagonal: isize) -> isize {
        let mut new = path.old - diagonal;
        let mut count = 0;
        while new + 1 < self.new.len() as isize
            && path.old + 1 < self.old.len() as isize
            && self.old[(path.old + 1) as usize] == self.new[(new + 1) as usize]
        {
            new += 1;
            path.old += 1;
            count += 1;
        }
        if count > 0 {
            path.last = self.push(count, Kind::Same, path.last);
        }
        new
    }

    fn done(&self, path: Path, new: isize) -> bool {
        path.old + 1 >= self.old.len() as isize && new + 1 >= self.new.len() as isize
    }

    fn run(&mut self) -> Option<Path> {
        let (old_len, new_len) = (self.old.len() as isize, self.new.len() as isize);
        let max = (self.old.len() + self.new.len()).min(MAX_DISTANCE) as isize;
        let mut best: Vec<Option<Path>> = vec![None; 2 * max as usize + 3];
        let slot = |diagonal: isize| (diagonal + max + 1) as usize;
        let mut first = Path {
            old: -1,
            last: None,
        };
        let new = self.common(&mut first, 0);
        if self.done(first, new) {
            return Some(first);
        }
        best[slot(0)] = Some(first);
        let (mut low, mut high) = (isize::MIN, isize::MAX);
        for distance in 1..=max {
            let mut diagonal = low.max(-distance);
            while diagonal <= high.min(distance) {
                let remove = best[slot(diagonal - 1)].take();
                let add = best[slot(diagonal + 1)];
                let add = add.filter(|p| (0..new_len).contains(&(p.old - diagonal)));
                let remove = remove.filter(|p| p.old + 1 < old_len);
                let mut path = match (remove, add) {
                    (None, None) => {
                        best[slot(diagonal)] = None;
                        diagonal += 2;
                        continue;
                    }
                    (None, Some(add)) => self.extend(add, 0, Kind::Added),
                    (Some(remove), Some(add)) if remove.old < add.old => {
                        self.extend(add, 0, Kind::Added)
                    }
                    (Some(remove), _) => self.extend(remove, 1, Kind::Removed),
                };
                let new = self.common(&mut path, diagonal);
                if self.done(path, new) {
                    return Some(path);
                }
                best[slot(diagonal)] = Some(path);
                if path.old + 1 >= old_len {
                    high = high.min(diagonal - 1);
                }
                if new + 1 >= new_len {
                    low = low.max(diagonal + 1);
                }
                diagonal += 2;
            }
        }
        None
    }
}

fn diff_lines<'a>(old: &'a [&'a str], new: &'a [&'a str]) -> Option<Vec<Part<'a>>> {
    let mut search = Search {
        old,
        new,
        steps: Vec::new(),
    };
    let path = search.run()?;
    let mut steps = Vec::new();
    let mut last = path.last;
    while let Some(at) = last {
        steps.push(search.steps[at]);
        last = search.steps[at].previous;
    }
    let (mut old_at, mut new_at) = (0, 0);
    let parts = steps.iter().rev().map(|step| {
        let lines = if step.kind == Kind::Removed {
            old_at += step.count;
            old[old_at - step.count..old_at].to_vec()
        } else {
            new_at += step.count;
            if step.kind == Kind::Same {
                old_at += step.count;
            }
            new[new_at - step.count..new_at].to_vec()
        };
        Part {
            kind: step.kind,
            lines,
        }
    });
    Some(parts.collect())
}

/// Everything between the shared first and last lines as one replacement.
struct Changed {
    start: usize,
    old_end: usize,
    new_end: usize,
}

fn changed(old: &[&str], new: &[&str]) -> Changed {
    let (mut start, mut old_end, mut new_end) = (0, old.len(), new.len());
    while start < old_end && start < new_end && old[start] == new[start] {
        start += 1;
    }
    while old_end > start && new_end > start && old[old_end - 1] == new[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }
    Changed {
        start,
        old_end,
        new_end,
    }
}

/// The numbered display diff and the first changed line of the new text.
pub fn display(old_text: &str, new_text: &str) -> (String, Option<usize>) {
    let (old, new) = (lines(old_text), lines(new_text));
    let parts = diff_lines(&old, &new).unwrap_or_else(|| {
        let c = changed(&old, &new);
        [
            (Kind::Same, &old[..c.start]),
            (Kind::Removed, &old[c.start..c.old_end]),
            (Kind::Added, &new[c.start..c.new_end]),
            (Kind::Same, &old[c.old_end..]),
        ]
        .into_iter()
        .filter(|(_, lines)| !lines.is_empty())
        .map(|(kind, lines)| Part {
            kind,
            lines: lines.to_vec(),
        })
        .collect()
    });
    let total = old_text
        .split('\n')
        .count()
        .max(new_text.split('\n').count());
    let width = total.to_string().len();
    let mut out = Vec::new();
    let (mut old_line, mut new_line) = (1, 1);
    let mut after_change = false;
    let mut first_changed = None;
    for (i, part) in parts.iter().enumerate() {
        let raw: Vec<&str> = part
            .lines
            .iter()
            .map(|line| line.strip_suffix('\n').unwrap_or(line))
            .collect();
        if part.kind != Kind::Same {
            first_changed.get_or_insert(new_line);
            for line in raw {
                let (sign, number) = if part.kind == Kind::Added {
                    ('+', &mut new_line)
                } else {
                    ('-', &mut old_line)
                };
                out.push(format!("{sign}{number:>width$} {line}"));
                *number += 1;
            }
            after_change = true;
            continue;
        }
        let before_change = parts.get(i + 1).is_some_and(|next| next.kind != Kind::Same);
        // The ranges of context shown: after the previous change, before the next one.
        let head = if after_change { CONTEXT } else { 0 };
        let tail = if before_change { CONTEXT } else { 0 };
        let all = raw.len() <= head + tail;
        let mut show = |range: &[&str], old_line: &mut usize, new_line: &mut usize| {
            for line in range {
                out.push(format!(" {:>width$} {line}", *old_line));
                *old_line += 1;
                *new_line += 1;
            }
        };
        if after_change || before_change {
            if all {
                show(&raw, &mut old_line, &mut new_line);
            } else {
                show(&raw[..head], &mut old_line, &mut new_line);
                let skipped = raw.len() - head - tail;
                out.push(format!(" {:>width$} ...", ""));
                old_line += skipped;
                new_line += skipped;
                for line in &raw[raw.len() - tail..] {
                    out.push(format!(" {old_line:>width$} {line}"));
                    old_line += 1;
                    new_line += 1;
                }
            }
        } else {
            old_line += raw.len();
            new_line += raw.len();
        }
        after_change = false;
    }
    (out.join("\n"), first_changed)
}

struct Hunk {
    old_start: usize,
    old_lines: usize,
    new_start: usize,
    new_lines: usize,
    lines: Vec<(char, String)>,
}

fn format_patch(path: &str, hunks: Vec<Hunk>) -> String {
    let mut out = vec![format!("--- {path}"), format!("+++ {path}")];
    for hunk in hunks {
        // An empty range is numbered by the line before it.
        let at = |start: usize, count: usize| start - usize::from(count == 0);
        out.push(format!(
            "@@ -{},{} +{},{} @@",
            at(hunk.old_start, hunk.old_lines),
            hunk.old_lines,
            at(hunk.new_start, hunk.new_lines),
            hunk.new_lines
        ));
        for (sign, line) in hunk.lines {
            match line.strip_suffix('\n') {
                Some(line) => out.push(format!("{sign}{line}")),
                None => {
                    out.push(format!("{sign}{line}"));
                    out.push("\\ No newline at end of file".to_owned());
                }
            }
        }
    }
    out.join("\n") + "\n"
}

fn signed<'a>(sign: char, lines: &'a [&'a str]) -> impl Iterator<Item = (char, String)> + 'a {
    lines.iter().map(move |line| (sign, (*line).to_owned()))
}

pub fn unified(path: &str, old_text: &str, new_text: &str) -> String {
    let (old, new) = (lines(old_text), lines(new_text));
    let Some(parts) = diff_lines(&old, &new) else {
        let c = changed(&old, &new);
        let leading = c.start.min(CONTEXT);
        let trailing = (old.len() - c.old_end).min(CONTEXT);
        let mut body: Vec<_> = signed(' ', &old[c.start - leading..c.start]).collect();
        body.extend(signed('-', &old[c.start..c.old_end]));
        body.extend(signed('+', &new[c.start..c.new_end]));
        body.extend(signed(' ', &old[c.old_end..c.old_end + trailing]));
        let start = c.start - leading + 1;
        return format_patch(
            path,
            vec![Hunk {
                old_start: start,
                new_start: start,
                old_lines: leading + c.old_end - c.start + trailing,
                new_lines: leading + c.new_end - c.start + trailing,
                lines: body,
            }],
        );
    };
    let mut hunks = Vec::new();
    let mut open: Option<Hunk> = None;
    let (mut old_line, mut new_line) = (1, 1);
    for (i, part) in parts.iter().enumerate() {
        let count = part.lines.len();
        if part.kind != Kind::Same {
            let hunk = open.get_or_insert_with(|| {
                let context = match i.checked_sub(1).map(|at| &parts[at].lines) {
                    Some(lines) => &lines[lines.len().saturating_sub(CONTEXT)..],
                    None => &[],
                };
                Hunk {
                    old_start: old_line - context.len(),
                    new_start: new_line - context.len(),
                    old_lines: 0,
                    new_lines: 0,
                    lines: signed(' ', context).collect(),
                }
            });
            if part.kind == Kind::Added {
                hunk.lines.extend(signed('+', &part.lines));
                new_line += count;
            } else {
                hunk.lines.extend(signed('-', &part.lines));
                old_line += count;
            }
            continue;
        }
        if let Some(mut hunk) = open.take() {
            if count <= CONTEXT * 2 && i + 1 < parts.len() {
                hunk.lines.extend(signed(' ', &part.lines));
                open = Some(hunk);
            } else {
                let context = count.min(CONTEXT);
                hunk.lines.extend(signed(' ', &part.lines[..context]));
                hunk.old_lines = old_line - hunk.old_start + context;
                hunk.new_lines = new_line - hunk.new_start + context;
                hunks.push(hunk);
            }
        }
        old_line += count;
        new_line += count;
    }
    if let Some(mut hunk) = open {
        hunk.old_lines = old_line - hunk.old_start;
        hunk.new_lines = new_line - hunk.new_start;
        hunks.push(hunk);
    }
    format_patch(path, hunks)
}
